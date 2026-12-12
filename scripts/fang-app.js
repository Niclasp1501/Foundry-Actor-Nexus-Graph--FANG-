import { mergeGraphData, valuesEqual, structurallyEqual } from "./fang-merge.mjs";
import * as fangView from "./fang-view.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const FANG_DEFAULT_PLACEHOLDER_IMG = "modules/fang/assets/placeholder-npc.svg";
const FANG_FALLBACK_PLACEHOLDER_IMG = "modules/fang/assets/placeholder-npc.svg";
const FANG_LEGACY_PLACEHOLDER_IMG_REGEX = /(?:^|\/)modules\/fang\/assets\/placeholder-npc-default\.webp(?:\?.*)?$/i;

/**
 * Fields that exist only while the graph is live and must never reach the journal flag.
 * `imgElement` is an HTMLImageElement, `index`/`vx`/`vy`/`fx`/`fy` belong to the d3
 * simulation, the underscore keys are lookup caches. Everything NOT listed here is
 * persisted — so a new data field never silently disappears just because someone
 * forgot to extend a save whitelist.
 */
const FANG_RUNTIME_NODE_FIELDS = ["imgElement", "index", "vx", "vy", "fx", "fy", "_gmJournalName", "_questJournalName"];
const FANG_RUNTIME_LINK_FIELDS = ["index", "imgElement"];
const FANG_RUNTIME_FACTION_FIELDS = ["imgElement", "index", "vx", "vy", "fx", "fy"];

/**
 * Storage schema version of the graph flag.
 *   1 (implicit) — links have no id, zones/relationshipTypes are not persisted
 *   2            — links carry a stable id, deny-list serialization
 *
 * The merge compares elements by id. Against a v1 state that is fatal: its links have
 * no id, so they do not appear in the id map and the merge reads that as "everything
 * was deleted". A v1 state must therefore be migrated by a plain overwrite first —
 * exactly what happened before merging existed. Only once both sides are v2 do the
 * three-way rules apply.
 */
const FANG_GRAPH_SCHEMA_VERSION = 2;

/**
 * Version of the extension interface (hooks, strategies, rail buttons). An extension
 * states the version it needs; the core refuses one that needs more than it offers.
 * Bump when a hook's arguments or a strategy's contract change, never for additions.
 */
export const FANG_EXTENSION_VERSION = 2;

/**
 * What FANG knows about each picture it shows in a node: its size, and the square that holds
 * its visible part. Tokens made for Foundry's token ring leave a wide transparent border for
 * the ring; drawn whole, the face sits small in an empty circle. Worked out once per picture.
 */
const FANG_IMAGE_INFO = new Map(); // src -> { w, h, trim: { x, y, zoom } } | "loading"
// The picture options and FANG's own ring, read once from the settings and kept current by
// their onChange: the canvas asks for them on every frame for every node.
export const fangNodeImageOptions = { autoCrop: true, ring: true, ringColor: "#7a7a7a", ringWidth: 3, background: "gradient", backgroundColor: "#fbf8f1", dark: false };

/** A colour mixed towards white: 0 leaves it, 1 is white. */
function fangTint(hex, amount) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    const mix = (c) => Math.round(c + (255 - c) * amount).toString(16).padStart(2, "0");
    return `#${mix(n >> 16)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
}

/** Which rail button belongs to which sidebar panel. Add a panel -> add a line here. */
const FANG_RAIL_BY_PANEL = {
    affiliation: "#fangRailAffiliation",
    view: "#fangRailPresentation",
    advanced: "#fangRailManage"
};

function normalizeLegacyPlaceholderImagePath(path) {
    if (typeof path !== "string") return path;
    const trimmed = path.trim();
    if (!trimmed) return trimmed;
    return FANG_LEGACY_PLACEHOLDER_IMG_REGEX.test(trimmed) ? FANG_DEFAULT_PLACEHOLDER_IMG : trimmed;
}

/**
 * Helper class for future premium features.
 * Currently returns true for all checks, but ready for license validation.
 */
class FangLicense {
    static isPremium() {
        // Today: always true. 
        // Future: Check game.settings.get("fang", "licenseKey") via Patreon API etc.
        return true;
    }
}

/**
 * Dedicated dialog for background customization.
 */
/**
 * FANG's settings in a window of their own: categories on the left, the settings of the
 * chosen one on the right, with room to read the hints. Resizable and movable like any
 * window; the fields themselves come from FangApplication#_renderSettingsInto.
 */
class FangSettingsWindow extends ApplicationV2 {
    static DEFAULT_OPTIONS = {
        id: "fang-settings",
        classes: ["fang-app-window", "fang-dialog", "fang-settings-window"],
        position: { width: 900, height: 820 },
        window: { title: "FANG.SettingsPanel.WindowTitle", icon: "fas fa-sliders", resizable: true, minimizable: true }
    };

    constructor(fangApp, options = {}) {
        super(options);
        this.fangApp = fangApp;
        this.category = "players";
    }

    async _renderHTML() {
        const app = this.fangApp;
        const esc = (v) => app._escapeHtml(String(v ?? ""));
        const sections = app._settingsSections();
        const root = document.createElement("div");
        root.className = "fang-app-container fang-settings-layout";
        root.innerHTML = `
            <nav class="fang-settings-nav" aria-label="${esc(app._localize("FANG.SettingsPanel.WindowTitle", "FANG settings"))}">
                ${sections.map(sec => `<button type="button" class="fang-settings-tab${sec.id === this.category ? " is-current" : ""}" data-category="${sec.id}" ${sec.id === this.category ? `aria-current="page"` : ""}>
                    <i class="fas ${sec.icon}" aria-hidden="true"></i><span>${esc(sec.title)}</span></button>`).join("")}
            </nav>
            <section class="fang-settings-content"></section>`;
        return root;
    }

    _replaceHTML(result, content) {
        content.replaceChildren(result);
    }

    _onRender(context, options) {
        super._onRender?.(context, options);
        const app = this.fangApp;
        const sections = app._settingsSections();
        const show = (id) => {
            this.category = id;
            this.element.querySelectorAll(".fang-settings-tab").forEach(btn => {
                const current = btn.dataset.category === id;
                btn.classList.toggle("is-current", current);
                if (current) btn.setAttribute("aria-current", "page"); else btn.removeAttribute("aria-current");
            });
            app._renderSettingsInto(this.element.querySelector(".fang-settings-content"), sections.find(sec => sec.id === id) ?? sections[0]);
        };
        this.element.querySelectorAll(".fang-settings-tab").forEach(btn => btn.addEventListener("click", () => show(btn.dataset.category)));
        show(this.category);
    }
}

class FangBackgroundConfig extends HandlebarsApplicationMixin(ApplicationV2) {
    static DEFAULT_OPTIONS = {
        id: "fang-background-config",
        classes: ["fang-app-window", "fang-dialog", "fang-background-config"],
        position: { width: 420, height: "auto" },
        window: {
            title: "FANG.UI.Background.BackgroundConfigTitle",
            resizable: false,
            minimizable: false
        }
    };

    static PARTS = {
        main: { template: "modules/fang/templates/background-settings.hbs" }
    };

    constructor(fangApp, options = {}) {
        super(options);
        this.fangApp = fangApp;
    }

    async _prepareContext(options) {
        const opacity = game.settings.get("fang", "canvasBackgroundOpacity");
        return {
            background: {
                mode: game.settings.get("fang", "canvasBackgroundMode"),
                color: game.settings.get("fang", "canvasBackgroundColor"),
                image: game.settings.get("fang", "canvasBackgroundImage"),
                blur: game.settings.get("fang", "canvasBackgroundBlur"),
                opacity: opacity,
                opacityPercent: Math.round(opacity * 100),
                preset: game.settings.get("fang", "canvasBackgroundPreset")
            },
            // An add-on may take over the custom image; then it also brings the controls.
            imageByAddon: !!game.modules.get("fang")?.api?.extension?.hasFeature?.("backgroundImage"),
            colors: [
                { hex: "#fdfbf7", name: game.i18n.localize("FANG.UI.Background.Palette.Parchment") },
                { hex: "#f4ece1", name: game.i18n.localize("FANG.UI.Background.Palette.Linen") },
                { hex: "#eee1c5", name: game.i18n.localize("FANG.UI.Background.Palette.WarmParchment") },
                { hex: "#e6d5b8", name: game.i18n.localize("FANG.UI.Background.Palette.AntiquePaper") },
                { hex: "#dcd0c0", name: game.i18n.localize("FANG.UI.Background.Palette.Canvas") },
                { hex: "#c8b99a", name: game.i18n.localize("FANG.UI.Background.Palette.Sand") },
                { hex: "#b9905e", name: game.i18n.localize("FANG.UI.Background.Palette.Leather") },
                { hex: "#8b5e3c", name: game.i18n.localize("FANG.UI.Background.Palette.AutumnLeaf") },
                { hex: "#a39171", name: game.i18n.localize("FANG.UI.Background.Palette.Sage") },
                { hex: "#5d6d7e", name: game.i18n.localize("FANG.UI.Background.Palette.SteelBlue") },
                { hex: "#223a55", name: game.i18n.localize("FANG.UI.Background.Palette.Navy") },
                { hex: "#36204e", name: game.i18n.localize("FANG.UI.Background.Palette.Purple") },
                { hex: "#3f556a", name: game.i18n.localize("FANG.UI.Background.Palette.Midnight") },
                { hex: "#3b0b0b", name: game.i18n.localize("FANG.UI.Background.Palette.Red") },
                { hex: "#3a3a3f", name: game.i18n.localize("FANG.UI.Background.Palette.Grey") },
                { hex: "#26242e", name: game.i18n.localize("FANG.UI.Background.Palette.Black") },
                { hex: "#3a4b22", name: game.i18n.localize("FANG.UI.Background.Palette.Forest") },
                { hex: "#2f4a4f", name: game.i18n.localize("FANG.UI.Background.Palette.Ocean") },
                { hex: "#5a3a33", name: game.i18n.localize("FANG.UI.Background.Palette.DeepMahogany") },
                { hex: "#424660", name: game.i18n.localize("FANG.UI.Background.Palette.Shadow") }
            ]
        };
    }

    _onRender(context, options) {
        super._onRender(context, options);
        const html = this.element;
        console.log("FANG | Rendering Background Config Dialog");

        // Mode Change
        const modeSelect = html.querySelector('select[name="bgMode"]');
        if (modeSelect) {
            modeSelect.addEventListener("change", async (e) => {
                const mode = e.target.value;
                console.log("FANG | Setting Mode:", mode);
                await game.settings.set("fang", "canvasBackgroundMode", mode);
                this.render(); // Re-render this dialog
                this.fangApp._applyBackground();
                game.socket.emit("module.fang", { action: "applyBackground" });
            });
        }

        // Color Palette (Single Click)
        html.querySelectorAll(".color-patch").forEach(patch => {
            patch.addEventListener("click", async (e) => {
                const color = e.currentTarget.dataset.color;
                console.log("FANG | Setting Color:", color);
                await game.settings.set("fang", "canvasBackgroundColor", color);
                this.render();
                this.fangApp._applyBackground();
                game.socket.emit("module.fang", { action: "applyBackground" });
            });
        });

        // Image Selection (File Picker)
        const imageInput = html.querySelector('input[name="bgImage"]');
        if (imageInput) {
            imageInput.addEventListener("change", async (e) => {
                await game.settings.set("fang", "canvasBackgroundImage", e.target.value);
                this.fangApp._applyBackground();
                game.socket.emit("module.fang", { action: "applyBackground" });
            });
        }

        const pickerBtn = html.querySelector('.file-picker[data-target="bgImage"]');
        if (pickerBtn) {
            pickerBtn.addEventListener("click", (e) => {
                // .implementation, not the bare global: the global is deprecated since V13
                // and gone in V15, and going through implementation lets a system swap in
                // its own picker.
                new foundry.applications.apps.FilePicker.implementation({
                    type: "image",
                    current: game.settings.get("fang", "canvasBackgroundImage"),
                    callback: async (path) => {
                        if (imageInput) imageInput.value = path;
                        await game.settings.set("fang", "canvasBackgroundImage", path);
                        this.fangApp._applyBackground();
                        game.socket.emit("module.fang", { action: "applyBackground" });
                    }
                }).render(true);
            });
        }

        // Blur Slider
        const blurInput = html.querySelector('input[name="bgBlur"]');
        if (blurInput) {
            const blurVal = html.querySelector("#bgBlurVal");
            blurInput.addEventListener("input", (e) => {
                if (blurVal) blurVal.innerText = `${e.target.value}px`;
                // Live preview without spamming world settings writes
                this.#previewImageLayer({
                    blur: parseInt(e.target.value),
                    opacity: parseFloat(html.querySelector('input[name="bgOpacity"]')?.value ?? "1"),
                    path: html.querySelector('input[name="bgImage"]')?.value ?? ""
                });
            });
            blurInput.addEventListener("change", async (e) => {
                await game.settings.set("fang", "canvasBackgroundBlur", parseInt(e.target.value));
                this.fangApp._applyBackground();
                game.socket.emit("module.fang", { action: "applyBackground" });
            });
        }

        // Opacity Slider
        const opacityInput = html.querySelector('input[name="bgOpacity"]');
        if (opacityInput) {
            const opacityVal = html.querySelector("#bgOpacityVal");
            opacityInput.addEventListener("input", (e) => {
                if (opacityVal) opacityVal.innerText = `${Math.round(e.target.value * 100)}%`;
                // Live preview without spamming world settings writes
                this.#previewImageLayer({
                    blur: parseInt(html.querySelector('input[name="bgBlur"]')?.value ?? "0"),
                    opacity: parseFloat(e.target.value),
                    path: html.querySelector('input[name="bgImage"]')?.value ?? ""
                });
            });
            opacityInput.addEventListener("change", async (e) => {
                await game.settings.set("fang", "canvasBackgroundOpacity", parseFloat(e.target.value));
                this.fangApp._applyBackground();
                game.socket.emit("module.fang", { action: "applyBackground" });
            });
        }

        // Preset Change
        const presetSelect = html.querySelector('select[name="bgPreset"]');
        if (presetSelect) {
            presetSelect.addEventListener("change", async (e) => {
                await game.settings.set("fang", "canvasBackgroundPreset", e.target.value);
                this.fangApp._applyBackground();
                game.socket.emit("module.fang", { action: "applyBackground" });
            });
        }

        // Preset Tiles (Preview Grid)
        html.querySelectorAll(".preset-tile").forEach(btn => {
            btn.addEventListener("click", async (e) => {
                const preset = e.currentTarget?.dataset?.preset;
                if (!preset) return;
                await game.settings.set("fang", "canvasBackgroundPreset", preset);
                this.fangApp._applyBackground();
                game.socket.emit("module.fang", { action: "applyBackground" });
                this.render();
            });
        });

        // An add-on that took over the image puts its controls into #fang-bg-extension.
        Hooks.callAll("fang.backgroundConfigRender", this, html);
    }

    #previewImageLayer({ blur, opacity, path }) {
        if (!this.fangApp?.element) return;
        const mode = game.settings.get("fang", "canvasBackgroundMode");
        if (mode !== "image") return;
        const layer = this.fangApp.element.querySelector("#fang-bg-layer");
        if (!layer) return;

        layer.classList.add("no-transition");
        if (path) {
            layer.style.backgroundImage = `url("${path}")`;
            layer.style.backgroundSize = "cover";
            layer.style.backgroundPosition = "center";
            layer.style.backgroundRepeat = "no-repeat";
            layer.style.transform = "scale(1.08)";
        }
        layer.style.filter = blur > 0 ? `blur(${blur}px)` : "";
        layer.style.opacity = `${opacity}`;
        setTimeout(() => layer.classList.remove("no-transition"), 60);
    }
}

export class FangApplication extends HandlebarsApplicationMixin(ApplicationV2) {
    static DEFAULT_OPTIONS = {
        id: "fang-app",
        classes: ["fang-app-window", "common-display"],
        position: {
            width: 1400,
            height: 950
        },
        window: {
            title: "Foundry Actor Nexus Graph (FANG)",
            resizable: true,
            minimizable: true,
            contentClasses: ["common-display"]
        }
    };

    static PARTS = {
        main: {
            template: "modules/fang/templates/fang-app.hbs"
        }
    };

    constructor(options) {
        super(options);
        this.graphData = { nodes: [], links: [] };
        this.simulation = null;
        // Optional strategies an extension may install. Both default to the built-in
        // three-way merge and the whole-graph relay; see _saveDataNow.
        this._saveStrategy = null;
        this._relayStrategy = null;
        Hooks.callAll("fang.appCreated", this);
        this.transform = null;
        this.zoom = null;
        this._initialZoomApplied = false;
        this._isSpotlightActive = false;
        this._isSyncCameraActive = false;
        this._remoteSyncing = false; // Guard to prevent feedback loops
        this._hoveredNodeId = null;
        this._hoveredFactionId = null;   // legend row under the pointer, see _factionAtLegendPoint
        this._legendHitAreas = [];
        this._hoverLoreTooltipEnabled = false;
        this._bgImageLoaded = new Map();
        this._searchQuery = "";
        this._searchIsolate = false;
        this._searchMatchedNodeIds = new Set();
        this._searchMatchedLinkIndices = new Set();
        this._searchUiVisible = false;
        this._groupingMode = "none";        // "none" | "faction" | "zone" — never two at once
        this._clusterTargets = null;
        this._layoutSnapshot = null;        // layout before grouping, restored on reset
        this._quickConnectMode = false;
        this._quickConnectSourceId = null;
        this._touchLongPressTimer = null;
        this._touchLongPressStart = null;
        this._suppressNextCanvasClick = false;
    }

    async _prepareContext(options) {
        const inPersonGaming = game.settings.get("fang", "inPersonGaming");
        const monitorName = game.settings.get("fang", "monitorDisplayName").toLowerCase();
        const hasMonitorPlayer = game.users.some(u => u.active && u.name.toLowerCase().includes(monitorName));

        return {
            ...await super._prepareContext(options),
            showMonitorControls: inPersonGaming && hasMonitorPlayer,
            isPremium: FangLicense.isPremium(),
            background: {
                mode: game.settings.get("fang", "canvasBackgroundMode"),
                color: game.settings.get("fang", "canvasBackgroundColor"),
                image: game.settings.get("fang", "canvasBackgroundImage"),
                blur: game.settings.get("fang", "canvasBackgroundBlur"),
                opacity: game.settings.get("fang", "canvasBackgroundOpacity"),
                preset: game.settings.get("fang", "canvasBackgroundPreset")
            }
        };
    }

    async _onFirstRender(context, options) {
        super._onFirstRender(context, options);

        // Load D3 JS from CDN if not already loaded (Only once)
        if (typeof d3 === "undefined") {
            await this.#loadD3();
        }

        // Persistent data loading (Only once)
        await this.loadData();
    }

    _normalizeFaction(faction = {}) {
        return {
            ...faction,
            description: typeof faction.description === "string" ? faction.description : "",
            playerVisible: faction.playerVisible !== false,
            showInLegendForPlayers: faction.showInLegendForPlayers !== false,
            showLinesForPlayers: faction.showLinesForPlayers !== false
        };
    }

    _normalizeZone(zone = {}) {
        const id = zone.id || foundry.utils.randomID();
        // A location is a place, not a group. Older data offered "organization" (that is
        // what factions are for) and court/underworld, which read as groups just as much
        // as places. Map them onto the closest place so nothing ends up with a type the
        // dropdown cannot show.
        const legacyTypes = { organization: "building", court: "building", underworld: "district" };
        const rawType = String(zone.type || "region");
        const type = legacyTypes[rawType] ?? rawType;

        return {
            ...zone,
            id,
            name: String(zone.name || this._localize("FANG.Zones.NewZone", "New Location")),
            type,
            color: String(zone.color || "#d4af37"),
            description: String(zone.description || ""),
            playerVisible: zone.playerVisible !== false,
            // A place can lie in another (a vault in a tower in a city), carry a picture,
            // and show players an alias instead of its name.
            parentId: zone.parentId || null,
            img: String(zone.img || ""),
            hidden: !!zone.hidden,
            displayName: String(zone.displayName || ""),
            // "visited": players learn of the place once they have been there, created it
            // themselves, or one of their characters belongs there. "open": everyone knows
            // it from the start. Older places count as "visited" too: the grouping by place
            // only ever showed places with a visible member, and those are known anyway.
            reveal: zone.reveal === "open" ? "open" : "visited",
            // Which part of the picture a round token shows: the point in the middle, in
            // percent of the picture, and how far it is zoomed in.
            imgView: this._normalizeImageView(zone.imgView),
            // The same picture as a wide 16:9 picture (the place window), cut on its own.
            bannerView: this._normalizeImageView(zone.bannerView)
        };
    }

    _normalizeImageView(view) {
        return {
            x: Number.isFinite(view?.x) ? Math.min(100, Math.max(0, view.x)) : 50,
            y: Number.isFinite(view?.y) ? Math.min(100, Math.max(0, view.y)) : 50,
            zoom: Number.isFinite(view?.zoom) ? Math.min(5, Math.max(1, view.zoom)) : 1
        };
    }

    /**
     * The picture of a place, cut the way its editor set it, as the inside of a round (or
     * any) box with overflow hidden. Used for every token of a place, here and in add-ons.
     */
    zoneImageHtml(zone, { src = null, view = "imgView" } = {}) {
        const img = src ?? zone?.img;
        if (!img) return "";
        const v = this._normalizeImageView(zone?.[view]);
        // Ein Ort kann ein Video als Bild haben, etwa eine bewegte Karte. Als CSS-Hintergrund
        // bleibt das leer (am 09.12.2026 die Y-Straße: ein leerer Kreis in der Chronik), also
        // steht dort das erste Bild des Videos, still und ohne Ton, mit demselben Ausschnitt.
        if (/\.(webm|mp4|m4v|ogv|ogg|mov)(?:[?#]|$)/i.test(img)) {
            const frame = img.includes("#") ? img : `${img}#t=0.1`;
            return `<video class="fang-zone-crop fang-zone-crop-video" src="${this._escapeHtml(frame)}" muted playsinline preload="metadata" disablepictureinpicture aria-hidden="true" tabindex="-1" style="object-position:${v.x}% ${v.y}%; transform-origin:${v.x}% ${v.y}%; transform:scale(${v.zoom});"></video>`;
        }
        return `<span class="fang-zone-crop" style="background-image:url('${this._escapeHtml(img)}'); background-position:${v.x}% ${v.y}%; transform-origin:${v.x}% ${v.y}%; transform:scale(${v.zoom});"></span>`;
    }

    // --- Places: one list for the whole module, and one way to pick and edit them ---

    _zoneById(id) {
        const zone = id ? (this.graphData?.zones ?? []).find(z => z.id === id) : null;
        return zone ? this._normalizeZone(zone) : null;
    }

    /**
     * Whether a user knows of a place. A GM knows every place. A player never knows a place
     * the GM keeps to themselves, always knows an open one, and knows one still to be
     * discovered only once it is known to them (see _zonesKnownTo).
     */
    _canUserSeeZone(zone, user = game.user) {
        if (!zone) return false;
        if (user?.isGM) return true;
        return fangView.canSeeZone(zone, user, this._zonesKnownTo(user));
    }

    /**
     * The places a player has come to know: the ones they created, the ones a character
     * they can see belongs to, and whatever an add-on adds (a journey in the chronicle,
     * say). Knowing a room does not mean knowing the place it lies in: a player who found
     * a cellar need not know whose house it is under. Worked out once per moment, because
     * every list of places asks for every place.
     */
    _zonesKnownTo(user = game.user) {
        const now = Date.now();
        if (this._knownZonesCache?.user === user?.id && now - this._knownZonesCache.at < 250) return this._knownZonesCache.set;
        const zones = this.graphData?.zones ?? [];
        const known = new Set();
        for (const z of zones) if (z.createdBy && z.createdBy === user?.id) known.add(z.id);
        for (const node of this.graphData?.nodes ?? []) {
            if (node.zoneId && this._canUserSeeNode?.(node, user) !== false) known.add(node.zoneId);
        }
        Hooks.callAll("fang.zonesKnown", this, user, known);
        this._knownZonesCache = { user: user?.id, at: now, set: known };
        return known;
    }

    /** What a user reads as the name: the alias while the place is hidden from them. */
    _zoneName(zone, user = game.user) {
        if (!zone) return "";
        if (!user?.isGM && zone.hidden) return zone.displayName || "???";
        return zone.name;
    }

    /** The place and everything inside it, however deep. */
    _zoneFamily(id) {
        const zones = this.graphData?.zones ?? [];
        const out = new Set(id ? [id] : []);
        for (let grew = true; grew;) {
            grew = false;
            for (const z of zones) if (z.parentId && out.has(z.parentId) && !out.has(z.id)) { out.add(z.id); grew = true; }
        }
        return out;
    }

    /** Places as a tree, flattened: each followed by what lies in it, with its depth. */
    _orderedZones(user = game.user, { exclude = null } = {}) {
        const zones = (this.graphData?.zones ?? []).map(z => this._normalizeZone(z))
            .filter(z => this._canUserSeeZone(z, user) && !exclude?.has(z.id));
        const known = new Set(zones.map(z => z.id));
        const byName = (a, b) => this._zoneName(a, user).localeCompare(this._zoneName(b, user));
        const out = [], seen = new Set();
        const walk = (zone, depth) => {
            if (seen.has(zone.id)) return;
            seen.add(zone.id);
            out.push({ zone, depth });
            for (const child of zones.filter(z => z.parentId === zone.id).sort(byName)) walk(child, depth + 1);
        };
        for (const top of zones.filter(z => !z.parentId || !known.has(z.parentId)).sort(byName)) walk(top, 0);
        for (const rest of zones) walk(rest, 0);
        return out;
    }

    /** A GM who may edit may change places; a player needs the right to, on top of that. */
    _canEditZones() {
        if (!game.user.isGM && !game.settings.get("fang", "playerPlaces")) return false;
        return this._canEditGraph(true);
    }

    /**
     * The one editor for a place, wherever it is opened from: the character editor, the
     * chronicle form, a menu or an add-on. Resolves with the saved place, or null.
     * `defaults` fills a new place (name, parentId).
     */
    openZoneEditor(zoneId = null, defaults = {}) {
        const host = this.element?.querySelector(".fang-app-container");
        if (!host) return Promise.resolve(null);
        // A missing right is said as such: asking for edit mode while it is on helps nobody.
        if (!game.user.isGM && !game.settings.get("fang", "playerPlaces")) {
            ui.notifications.warn(this._localize("FANG.Messages.NoPlaceRight", "You may not create or change places. The GM can allow it in FANG's settings."));
            return Promise.resolve(null);
        }
        if (!this._canEditZones()) {
            ui.notifications.warn(this._localize("FANG.Messages.EditModeRequired", "Switch on edit mode first."));
            return Promise.resolve(null);
        }
        const isGM = game.user.isGM;
        const existing = this._zoneById(zoneId);
        // A player never opens a place hidden from them: the form would show its real name.
        if (existing && !isGM && (existing.hidden || existing.playerVisible === false)) return Promise.resolve(null);
        const zone = existing ?? this._normalizeZone({ name: defaults.name || "", parentId: defaults.parentId || null });
        // A new place starts without a name: a placeholder name would only have to be deleted.
        if (!existing) { zone.name = defaults.name || ""; zone.reveal = "visited"; }
        const esc = (v) => this._escapeHtml(String(v ?? ""));
        const t = (key, fallback) => this._localize(key, fallback);
        const family = existing ? this._zoneFamily(existing.id) : new Set();
        const parentOptions = this._orderedZones(game.user, { exclude: family })
            .map(({ zone: z, depth }) => `<option value="${esc(z.id)}" ${z.id === zone.parentId ? "selected" : ""}>${"\u00a0\u00a0".repeat(depth)}${depth ? "\u203a " : ""}${esc(this._zoneName(z))}</option>`).join("");
        const visibility = zone.playerVisible === false ? "gm" : (zone.hidden ? "hidden" : (zone.reveal === "visited" ? "visited" : "open"));
        const closeLabel = t("FANG.UI.ClosePanel", "Close");
        const panel = document.createElement("div");
        panel.className = "fang-canvas-prompt-panel fang-zone-editor";
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.tabIndex = -1;
        panel.innerHTML = `
            <div class="fang-canvas-prompt-card">
                <header class="fang-canvas-prompt-header">
                    <h3><i class="fas fa-map-location-dot" aria-hidden="true"></i> ${esc(existing ? t("FANG.Zones.EditTitle", "Edit place") : t("FANG.Zones.NewTitle", "New place"))}</h3>
                    <button type="button" class="fang-canvas-prompt-close" title="${esc(closeLabel)}" aria-label="${esc(closeLabel)}"><i class="fas fa-times" aria-hidden="true"></i></button>
                </header>
                <div class="fang-canvas-prompt-body fang-zone-editor-body">
                    <!-- What the place is on the left, its picture on the right: one column of
                         both meant scrolling past the picture to reach the description. -->
                    <div class="fang-zone-cols">
                    <div class="fang-canvas-prompt-fields fang-zone-col">
                        <label for="fang-zone-f-name">${esc(t("FANG.Zones.NameLabel", "Name"))}</label>
                        <input type="text" id="fang-zone-f-name" class="fang-zone-f-name" value="${esc(zone.name)}" placeholder="${esc(t("FANG.Zones.NamePlaceholder", "Place name"))}">
                        <label for="fang-zone-f-parent">${esc(t("FANG.Zones.ParentLabel", "Lies in"))}</label>
                        <select id="fang-zone-f-parent" class="fang-zone-f-parent"><option value="">${esc(t("FANG.Zones.NoParent", "A place of its own"))}</option>${parentOptions}</select>
                        ${isGM ? `
                        <label for="fang-zone-f-vis">${esc(t("FANG.Zones.VisibilityLabel", "For players"))}</label>
                        <select id="fang-zone-f-vis" class="fang-zone-f-vis">
                            <option value="visited" ${visibility === "visited" ? "selected" : ""}>${esc(t("FANG.Zones.RevealVisited", "Once they have been there"))}</option>
                            <option value="open" ${visibility === "open" ? "selected" : ""}>${esc(t("FANG.Zones.RevealOpen", "Known from the start"))}</option>
                            <option value="hidden" ${visibility === "hidden" ? "selected" : ""}>${esc(t("FANG.Dialogs.ActorDropHidden", "Show hidden"))}</option>
                            <option value="gm" ${visibility === "gm" ? "selected" : ""}>${esc(t("FANG.Dialogs.ActorDropGMOnly", "GM only"))}</option>
                        </select>
                        <p class="hint fang-zone-reveal-hint">${esc(t("FANG.Zones.RevealHint", "Players see a place once they have been there, a character of theirs belongs there, or they created it. Choose \"Known from the start\" for a place everybody knows."))}</p>
                        <label for="fang-zone-f-alias" class="fang-zone-alias-row">${esc(t("FANG.Dialogs.IdentityAlias", "Alias"))}</label>
                        <input type="text" id="fang-zone-f-alias" class="fang-zone-f-alias fang-zone-alias-row" value="${esc(zone.displayName)}" placeholder="???">` : ""}
                        <label for="fang-zone-f-desc">${esc(t("FANG.Zones.DescriptionLabel", "Description"))}</label>
                        <textarea id="fang-zone-f-desc" class="fang-zone-f-desc" placeholder="${esc(t("FANG.Zones.DescriptionPlaceholder", "Short description"))}">${esc(zone.description)}</textarea>
                        <div class="fang-zone-extension"></div>
                    </div>
                    <div class="fang-canvas-prompt-fields fang-zone-col">
                        <label for="fang-zone-f-img">${esc(t("FANG.Zones.ImageLabel", "Image"))}</label>
                        <div class="fang-zone-img-row">
                            <input type="text" id="fang-zone-f-img" class="fang-zone-f-img" value="${esc(zone.img)}" placeholder="path/to/image.webp">
                            <button type="button" class="fang-zone-browse" data-tooltip="${esc(t("FILES.BrowseTooltip", "Browse"))}" aria-label="${esc(t("FILES.BrowseTooltip", "Browse"))}"><i class="fas fa-folder-open" aria-hidden="true"></i></button>
                            <input type="color" class="fang-zone-f-color" value="${esc(zone.color)}" data-tooltip="${esc(t("FANG.Zones.ColorLabel", "Colour when grouping"))}" aria-label="${esc(t("FANG.Zones.ColorLabel", "Colour when grouping"))}">
                        </div>
                        <div class="fang-zone-cropper" ${zone.img ? "" : "hidden"}>
                            <label>${esc(t("FANG.Zones.CropLabel", "Part of the picture shown"))}</label>
                            <div class="fang-zone-crop-panes">
                                ${[["imgView", "is-round", t("FANG.Zones.CropRound", "Token")], ["bannerView", "is-wide", t("FANG.Zones.CropWide", "Place window (16:9)")]].map(([key, shape, label]) => `
                                <div class="fang-zone-crop-pane ${shape}">
                                    <div class="fang-zone-crop-frame ${shape}" data-view="${key}" tabindex="0" aria-label="${esc(label)}"></div>
                                    <small>${esc(label)}</small>
                                    <input type="range" class="fang-zone-crop-zoom" data-view="${key}" min="1" max="5" step="0.05" value="${zone[key].zoom}" aria-label="${esc(t("FANG.Zones.CropZoom", "Zoom"))}">
                                </div>`).join("")}
                            </div>
                            <p class="hint">${esc(t("FANG.Zones.CropHint", "Drag the picture to move it, scroll or use the slider to zoom."))}</p>
                            <button type="button" class="fang-zone-crop-reset"><i class="fas fa-rotate-left" aria-hidden="true"></i> ${esc(t("FANG.Zones.CropReset", "Whole picture"))}</button>
                        </div>
                    </div>
                    </div>
                </div>
                <div class="fang-canvas-prompt-actions">
                    <button type="button" class="fang-canvas-prompt-action primary fang-zone-save"><i class="fas fa-save" aria-hidden="true"></i> <span>${esc(t("FANG.Dialogs.BtnSave", "Save"))}</span></button>
                    <button type="button" class="fang-canvas-prompt-action fang-zone-cancel"><i class="fas fa-times" aria-hidden="true"></i> <span>${esc(t("FANG.Dialogs.BtnCancel", "Cancel"))}</span></button>
                    ${existing ? `<button type="button" class="fang-canvas-prompt-action fang-zone-delete"><i class="fas fa-trash" aria-hidden="true"></i> <span>${esc(t("FANG.Zones.Delete", "Delete place"))}</span></button>` : ""}
                </div>
            </div>`;
        host.appendChild(panel);
        // An add-on keeps its own fields about a place here (a scene, say).
        Hooks.callAll("fang.zoneEditorRender", this, panel.querySelector(".fang-zone-extension"), zone);

        return new Promise((resolve) => {
            let done = false;
            const finish = (result) => {
                if (done) return;
                done = true;
                window.removeEventListener("keydown", onKey, true);
                panel.remove();
                resolve(result);
            };
            // Escape closes this card and nothing underneath it, such as the character editor.
            const onKey = (event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopImmediatePropagation();
                finish(null);
            };
            window.addEventListener("keydown", onKey, true);
            panel.addEventListener("mousedown", (event) => { if (event.target === panel) finish(null); });
            panel.querySelector(".fang-canvas-prompt-close").addEventListener("click", () => finish(null));
            panel.querySelector(".fang-zone-cancel").addEventListener("click", () => finish(null));
            const vis = panel.querySelector(".fang-zone-f-vis");
            const showAlias = () => panel.querySelectorAll(".fang-zone-alias-row").forEach(el => { el.hidden = vis?.value !== "hidden"; });
            vis?.addEventListener("change", showAlias);
            showAlias();
            const img = panel.querySelector(".fang-zone-f-img");
            // The cut of the picture: drag to move, wheel or slider to zoom, seen in a circle
            // the way the token will show it.
            // Two cuts of one picture: the round token and the wide picture of the place
            // window. Each is dragged and zoomed on its own, seen the way it will show.
            const views = { imgView: { ...zone.imgView }, bannerView: { ...zone.bannerView } };
            const cropper = panel.querySelector(".fang-zone-cropper");
            const paint = () => {
                const src = img.value.trim();
                cropper.hidden = !src;
                for (const frame of panel.querySelectorAll(".fang-zone-crop-frame")) {
                    const key = frame.dataset.view;
                    frame.innerHTML = src ? this.zoneImageHtml({ [key]: views[key] }, { src, view: key }) : "";
                    const slider = panel.querySelector(`.fang-zone-crop-zoom[data-view="${key}"]`);
                    if (slider) slider.value = String(views[key].zoom);
                }
            };
            img.addEventListener("input", paint);
            img.addEventListener("change", paint);
            panel.querySelectorAll(".fang-zone-crop-zoom").forEach(slider => slider.addEventListener("input", () => { views[slider.dataset.view].zoom = Number(slider.value); paint(); }));
            for (const frame of panel.querySelectorAll(".fang-zone-crop-frame")) {
                const view = views[frame.dataset.view];
                frame.addEventListener("wheel", (event) => {
                    event.preventDefault();
                    view.zoom = Math.min(5, Math.max(1, view.zoom * (event.deltaY < 0 ? 1.08 : 1 / 1.08)));
                    paint();
                }, { passive: false });
                frame.addEventListener("pointerdown", (event) => {
                    event.preventDefault();
                    frame.setPointerCapture?.(event.pointerId);
                    const start = { px: event.clientX, py: event.clientY, x: view.x, y: view.y };
                    const w = frame.clientWidth || 140, h = frame.clientHeight || 140;
                    const move = (e) => {
                        // Dragging the picture right shows more of its left side.
                        view.x = Math.min(100, Math.max(0, start.x - (e.clientX - start.px) * 100 / (w * view.zoom)));
                        view.y = Math.min(100, Math.max(0, start.y - (e.clientY - start.py) * 100 / (h * view.zoom)));
                        paint();
                    };
                    const up = () => { frame.removeEventListener("pointermove", move); frame.removeEventListener("pointerup", up); };
                    frame.addEventListener("pointermove", move);
                    frame.addEventListener("pointerup", up);
                });
                frame.addEventListener("keydown", (event) => {
                    const step = { ArrowLeft: [-2, 0], ArrowRight: [2, 0], ArrowUp: [0, -2], ArrowDown: [0, 2] }[event.key];
                    if (!step) return;
                    event.preventDefault();
                    view.x = Math.min(100, Math.max(0, view.x + step[0]));
                    view.y = Math.min(100, Math.max(0, view.y + step[1]));
                    paint();
                });
            }
            panel.querySelector(".fang-zone-crop-reset").addEventListener("click", () => {
                for (const v of Object.values(views)) Object.assign(v, { x: 50, y: 50, zoom: 1 });
                paint();
            });
            paint();
            panel.querySelector(".fang-zone-browse").addEventListener("click", () => {
                new foundry.applications.apps.FilePicker.implementation({ type: "image", current: img.value || "", callback: (path) => { img.value = path; paint(); } }).render(true);
            });
            panel.querySelector(".fang-zone-save").addEventListener("click", async () => {
                const name = panel.querySelector(".fang-zone-f-name").value.trim();
                if (!name) { panel.querySelector(".fang-zone-f-name").focus(); return; }
                const zones = this.graphData.zones = Array.isArray(this.graphData.zones) ? this.graphData.zones : [];
                const next = this._normalizeZone({
                    ...(zones.find(z => z.id === zone.id) ?? {}),
                    id: zone.id,
                    name,
                    // A place this user does not know was never offered as "lies in"; an empty
                    // choice then means "unchanged", not "a place of its own".
                    parentId: panel.querySelector(".fang-zone-f-parent").value
                        || (zone.parentId && !this._canUserSeeZone(this._zoneById(zone.parentId)) ? zone.parentId : null),
                    img: img.value.trim(),
                    imgView: { ...views.imgView },
                    bannerView: { ...views.bannerView },
                    color: panel.querySelector(".fang-zone-f-color").value,
                    description: panel.querySelector(".fang-zone-f-desc").value.trim(),
                    ...(vis ? {
                        playerVisible: vis.value !== "gm",
                        hidden: vis.value === "hidden",
                        reveal: vis.value === "visited" ? "visited" : "open",
                        displayName: vis.value === "hidden" ? (panel.querySelector(".fang-zone-f-alias").value.trim()) : ""
                    } : {})
                });
                if (!existing && !isGM) next.createdBy = game.user.id;
                this._knownZonesCache = null;
                Hooks.callAll("fang.zoneEditorSaving", this, next, panel.querySelector(".fang-zone-extension"));
                const index = zones.findIndex(z => z.id === next.id);
                if (index === -1) zones.push(next); else zones[index] = next;
                await this.saveData();
                this.ticked?.();
                Hooks.callAll("fang.zonesChanged", this, { zone: next, created: !existing });
                finish(next);
            });
            panel.querySelector(".fang-zone-delete")?.addEventListener("click", async () => {
                const confirmed = await foundry.applications.api.DialogV2.confirm({
                    window: { title: t("FANG.Zones.DeleteTitle", "Delete place?") },
                    content: `<p>${esc(t("FANG.Zones.DeleteBody", "{name} is removed. What lies in it moves up one level, characters keep everything else.").replace("{name}", zone.name))}</p>`,
                    yes: { label: t("FANG.Zones.Delete", "Delete place"), icon: "fas fa-trash" },
                    no: { label: t("FANG.Dialogs.BtnCancel", "Cancel") },
                    defaultYes: false
                });
                if (!confirmed) return;
                this._deleteZone(zone.id);
                await this.saveData();
                this.ticked?.();
                Hooks.callAll("fang.zonesChanged", this, { zone, deleted: true });
                finish(null);
            });
            panel.focus();
            if (!existing) panel.querySelector(".fang-zone-f-name").focus();
        });
    }

    /** Remove a place: what lay in it moves up one level, nobody points at nothing. */
    _deleteZone(id) {
        const zones = this.graphData.zones ?? [];
        const gone = zones.find(z => z.id === id);
        if (!gone) return;
        for (const z of zones) if (z.parentId === id) z.parentId = gone.parentId || null;
        for (const node of this.graphData.nodes ?? []) if (node.zoneId === id) node.zoneId = gone.parentId || null;
        this.graphData.zones = zones.filter(z => z.id !== id);
    }

    /**
     * A place field for any form: the places as a tree, "New place..." at the end and a pen
     * for the one chosen. Returns an object whose `value` is the chosen id or "".
     * `extra` adds options after the places (value/label), for an add-on's own choices.
     */
    renderZonePicker(host, { value = "", noneLabel = null, extra = [], onChange = null } = {}) {
        if (!host) return { value: "" };
        const esc = (v) => this._escapeHtml(String(v ?? ""));
        const t = (key, fallback) => this._localize(key, fallback);
        const canEdit = this._canEditZones();
        host.classList.add("fang-zone-picker");
        host.innerHTML = `<select class="fang-zone-picker-select"></select>
            ${canEdit ? `<button type="button" class="fang-zone-picker-edit" data-tooltip="${esc(t("FANG.Zones.EditTitle", "Edit place"))}" aria-label="${esc(t("FANG.Zones.EditTitle", "Edit place"))}"><i class="fas fa-pen" aria-hidden="true"></i></button>` : ""}`;
        const select = host.querySelector("select");
        const edit = host.querySelector(".fang-zone-picker-edit");
        let current = value || "";
        const fill = () => {
            const tree = this._orderedZones();
            select.innerHTML = `<option value="">${esc(noneLabel ?? t("FANG.Zones.NoPlace", "No place"))}</option>`
                + tree.map(({ zone, depth }) => `<option value="${esc(zone.id)}">${"\u00a0\u00a0".repeat(depth)}${depth ? "\u203a " : ""}${esc(this._zoneName(zone))}</option>`).join("")
                + extra.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("")
                + (canEdit ? `<option value="__new">${esc(t("FANG.Zones.NewOption", "+ New place..."))}</option>` : "");
            // A place this user cannot see stays selected without being shown.
            if (current && ![...select.options].some(o => o.value === current)) {
                select.insertAdjacentHTML("afterbegin", `<option value="${esc(current)}" hidden>???</option>`);
            }
            select.value = current;
            const chosen = this._zoneById(select.value);
            if (edit) edit.disabled = !chosen || (!game.user.isGM && (chosen.hidden || chosen.playerVisible === false));
        };
        fill();
        select.addEventListener("change", async () => {
            if (select.value !== "__new") { current = select.value; fill(); onChange?.(current); return; }
            select.value = current;
            const made = await this.openZoneEditor(null, { parentId: this._zoneById(current)?.id ?? null });
            if (made) { current = made.id; onChange?.(current); }
            fill();
        });
        edit?.addEventListener("click", async () => {
            if (!current) return;
            await this.openZoneEditor(current);
            if (!this._zoneById(current)) { current = ""; onChange?.(current); }
            fill();
        });
        return { get value() { return current; }, set value(v) { current = v || ""; fill(); }, refresh: fill };
    }

    /** The context menu's "Assign place": the picker alone, without the whole editor. */
    async _openAssignZone(node) {
        if (!this._canEditGraph()) return;
        const host = this.element?.querySelector(".fang-app-container");
        if (!host) return;
        const esc = (v) => this._escapeHtml(String(v ?? ""));
        const t = (key, fallback) => this._localize(key, fallback);
        const isItem = node.placeholderType === "item";
        const panel = document.createElement("div");
        panel.className = "fang-canvas-prompt-panel fang-zone-assign";
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.tabIndex = -1;
        panel.innerHTML = `
            <div class="fang-canvas-prompt-card">
                <header class="fang-canvas-prompt-header">
                    <h3><i class="fas fa-location-dot" aria-hidden="true"></i> ${esc(t(isItem ? "FANG.Zones.AssignItemTitle" : "FANG.Zones.AssignTitle", isItem ? "Where does {name} lie?" : "Where does {name} belong?").replace("{name}", this._getSafeNodeName(node)))}</h3>
                    <button type="button" class="fang-canvas-prompt-close" aria-label="${esc(t("FANG.UI.ClosePanel", "Close"))}"><i class="fas fa-times" aria-hidden="true"></i></button>
                </header>
                <div class="fang-canvas-prompt-body"><div class="fang-zone-assign-picker"></div></div>
                <div class="fang-canvas-prompt-actions">
                    <button type="button" class="fang-canvas-prompt-action primary fang-zone-save"><i class="fas fa-save" aria-hidden="true"></i> <span>${esc(t("FANG.Dialogs.BtnSave", "Save"))}</span></button>
                    <button type="button" class="fang-canvas-prompt-action fang-zone-cancel"><i class="fas fa-times" aria-hidden="true"></i> <span>${esc(t("FANG.Dialogs.BtnCancel", "Cancel"))}</span></button>
                </div>
            </div>`;
        host.appendChild(panel);
        const picker = this.renderZonePicker(panel.querySelector(".fang-zone-assign-picker"), { value: node.zoneId || "" });
        const close = () => panel.remove();
        panel.addEventListener("mousedown", (event) => { if (event.target === panel) close(); });
        panel.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } });
        panel.querySelector(".fang-canvas-prompt-close").addEventListener("click", close);
        panel.querySelector(".fang-zone-cancel").addEventListener("click", close);
        panel.querySelector(".fang-zone-save").addEventListener("click", async () => {
            const stored = this.graphData.nodes.find(n => n.id === node.id);
            if (stored) stored.zoneId = picker.value || null;
            close();
            await this.saveData();
            this.ticked?.();
        });
        panel.focus();
    }

    _getDefaultRelationshipTypes() {
        return [
            { id: "ally", label: this._localize("FANG.RelationshipTypes.Ally", "Ally"), color: "#2f9e44", dash: "" },
            { id: "enemy", label: this._localize("FANG.RelationshipTypes.Enemy", "Enemy"), color: "#b91c1c", dash: "" },
            { id: "family", label: this._localize("FANG.RelationshipTypes.Family", "Family"), color: "#d97706", dash: "" },
            // Note: there is deliberately no "faction" type here. Belonging to a faction
            // is set in the faction manager and shown as a ring on the character —
            // offering it as a relationship type as well said the same thing twice, in a
            // place where it could never actually change the membership. "hierarchy"
            // covers what those links really expressed: reports to, works for, serves.
            { id: "hierarchy", label: this._localize("FANG.RelationshipTypes.Hierarchy", "Hierarchy"), color: "#2563eb", dash: "8,5" },
            { id: "quest", label: this._localize("FANG.RelationshipTypes.Quest", "Quest"), color: "#9333ea", dash: "4,4" },
            { id: "unknown", label: this._localize("FANG.RelationshipTypes.Unknown", "Unknown"), color: "#6b7280", dash: "2,5" }
        ];
    }

    _normalizeRelationshipType(type = {}) {
        return {
            ...type,
            id: String(type.id || foundry.utils.randomID()),
            label: String(type.label || type.name || this._localize("FANG.RelationshipTypes.Custom", "Custom")),
            color: String(type.color || "#888888"),
            dash: String(type.dash || "")
        };
    }

    _getRelationshipType(typeId) {
        const types = Array.isArray(this.graphData?.relationshipTypes) && this.graphData.relationshipTypes.length
            ? this.graphData.relationshipTypes.map(type => this._normalizeRelationshipType(type))
            : this._getDefaultRelationshipTypes();
        return types.find(type => type.id === typeId) || null;
    }

    /**
     * Every faction a node belongs to, primary first.
     *
     * factionIds is the truth. factionId stays as a mirror of its first entry, because three
     * things outside this list still expect a single id: an older FANG reading a graph saved
     * by a newer one, an exported file taken to another world, and the Diploglass sync that
     * writes membership from another module. Keeping the mirror costs one line per write and
     * saves a migration for all three.
     */
    _getNodeFactionIds(node) {
        if (!node) return [];
        const liste = Array.isArray(node.factionIds) ? node.factionIds.filter(Boolean).map(String) : [];
        if (!liste.length && node.factionId) liste.push(String(node.factionId));
        return [...new Set(liste)];
    }

    /**
     * The one faction that decides where a node sits. Position cannot be shared: the cluster
     * force pulls a node to a single point, and a faction's area is clamped to its own grid
     * cell so two areas can never overlap. Everything that is only drawn - the ring, the
     * member lines, the legend - takes the whole list.
     */
    _getPrimaryFactionId(node) {
        return this._getNodeFactionIds(node)[0] ?? null;
    }

    /** Writes list and mirror together, so the two can never drift apart. */
    _setNodeFactionIds(node, ids = []) {
        if (!node) return;
        const liste = [...new Set((ids || []).filter(Boolean).map(String))];
        node.factionIds = liste;
        node.factionId = liste[0] ?? null;
    }

    _nodeBelongsToFaction(node, factionId) {
        return !!factionId && this._getNodeFactionIds(node).includes(String(factionId));
    }

    _isFactionVisibleToCurrentUser(faction) {
        return this._isFactionVisibleToUser(faction, game.user);
    }

    _isFactionVisibleToUser(faction, user = game.user) {
        return fangView.canSeeFaction(faction, user);
    }

    _shouldShowFactionLinesToCurrentUser(faction) {
        if (!this._isFactionVisibleToCurrentUser(faction)) return false;
        return faction.showLinesForPlayers !== false;
    }

    _shouldShowFactionInLegendToCurrentUser(faction) {
        if (!this._isFactionVisibleToCurrentUser(faction)) return false;
        return faction.showInLegendForPlayers !== false;
    }

    _canUserSeeNode(node, user = game.user) {
        // Hidden nodes are still player-managed contacts, so a player keeps interacting
        // with the safe facade. Note what this does and does not do: it decides what gets
        // drawn, not what gets sent. The real name travels to every client inside the graph
        // flag either way - see "Visibility is a display filter" in AGENTS.md.
        // The rule itself lives in fang-view.mjs, shared with view.forUser.
        return fangView.canSeeNode(node, user);
    }

    _isNodeHiddenForUser(node, user = game.user) {
        return fangView.isNodeHidden(node, user);
    }

    _canUserSeeQuest(node, quest, user = game.user) {
        if (!node || !quest) return false;
        if (!this._canUserSeeNode(node, user)) return false;
        if (user?.isGM) return true;
        return quest.visibleToPlayers !== false;
    }

    _canUserSeeLink(link, user = game.user) {
        if (!link) return false;
        if (!user?.isGM && fangView.isLinkGmOnly(link)) return false;
        const sourceNode = this._resolveNodeReference(link.source);
        const targetNode = this._resolveNodeReference(link.target);
        return this._canUserSeeNode(sourceNode, user) && this._canUserSeeNode(targetNode, user);
    }

    _getVisibleNodesForUser(user = game.user) {
        return (this.graphData?.nodes || []).filter(node => this._canUserSeeNode(node, user));
    }

    _getVisibleLinksForUser(user = game.user) {
        return (this.graphData?.links || []).filter(link => this._canUserSeeLink(link, user));
    }

    _getVisibleNodeIdSetForUser(user = game.user) {
        return new Set(this._getVisibleNodesForUser(user).map(node => node.id));
    }

    _canUseGraphAction(action, target, user = game.user) {
        const hasLock = this._canEditGraph(true);
        switch (action) {
            case "viewNode":
            case "spotlightNode":
                return this._canUserSeeNode(target, user);
            case "viewLink":
            case "spotlightLink":
                return this._canUserSeeLink(target, user);
            case "manageQuests":
                return user?.isGM ? hasLock || this._getNodeQuestsForUser(target, user).length > 0 : this._getNodeQuestsForUser(target, user).length > 0;
            case "edit":
            case "delete":
            case "addQuest":
                return hasLock;
            default:
                return false;
        }
    }

    _resolveNodeReference(ref) {
        if (!ref) return null;
        if (typeof ref === "object") return ref;
        return this.graphData?.nodes?.find(n => n.id === ref) ?? null;
    }

    _getSafeNodeName(node, user = game.user) {
        if (!node) return game.i18n.localize("FANG.Dropdowns.Unknown");
        if (this._isNodeHiddenForUser(node, user)) {
            return node.displayName || game.i18n.localize("FANG.Dropdowns.Unknown");
        }
        return node.name || game.i18n.localize("FANG.Dropdowns.Unknown");
    }

    _getNodeQuestsForUser(node, user = game.user) {
        if (this._isNodeHiddenForUser(node, user) && node.showHiddenQuestsToPlayers === false) return [];
        const quests = Array.isArray(node?.questUuids) ? node.questUuids : [];
        return quests.filter(q => this._canUserSeeQuest(node, q, user));
    }

    _localize(key, fallback) {
        const value = game.i18n.localize(key);
        return value && value !== key ? value : fallback;
    }

    /**
     * Wie jemand in FANG heisst: die zugewiesene Figur zuerst, das Konto dahinter.
     *
     * Am Tisch denkt die Spielleitung in Figuren, nicht in Anmeldungen; bei einem
     * Konto wie "Testnutzer2" weiss niemand mehr, wer dahintersteckt. Ein Konto
     * ohne Figur, etwa ein Monitor oder die Spielleitung, behaelt seinen Namen.
     *
     * @param {User|null} user
     * @param {string} [fallback]  gespeicherter Name, wenn es das Konto nicht mehr gibt
     * @returns {string} Klartext, zum Beispiel fuer Tooltips und Auswahllisten
     */
    _personLabel(user, fallback = "") {
        if (!user) return fallback || "";
        const figur = user.character?.name;
        return figur ? `${figur} (${user.name})` : user.name;
    }

    /** Wie _personLabel, als HTML: die Figur, dahinter klein das Konto. */
    _personHtml(user, fallback = "") {
        if (!user) return this._escapeHtml(fallback || "");
        const figur = user.character?.name;
        return figur
            ? `${this._escapeHtml(figur)} <small class="fang-login-name">${this._escapeHtml(user.name)}</small>`
            : this._escapeHtml(user.name);
    }

    _escapeHtml(value) {
        const escapeHtml = foundry.utils.escapeHTML ?? ((input) => String(input ?? "").replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        }[char])));
        return escapeHtml(String(value ?? ""));
    }

    /**
     * The game days the chronicle already knows, newest first. Offering these as a list is what
     * makes back-dating reliable: typing "12. Hammer" a second time with a different spelling
     * used to create a second day group that looks identical and sorts somewhere else entirely.
     */
    /**
     * What the active calendar offers a date picker: month names with their real lengths, and
     * where "now" sits. Built from Foundry's own calendar, because that is the one that can
     * convert components back into a timestamp. Returns null when there is no usable calendar --
     * then the form falls back to a plain text field.
     */
    _getCalendarPickerModel() {
        const calendar = game.time?.calendar;
        if (!calendar || typeof calendar.componentsToTime !== "function" || typeof calendar.timeToComponents !== "function") return null;
        const months = calendar.months?.values;
        if (!Array.isArray(months) || !months.length) return null;

        const now = calendar.timeToComponents(Number.isFinite(game.time?.worldTime) ? game.time.worldTime : 0);
        const year = this._calendarNumber(now?.year) ?? 0;
        const leap = typeof calendar.isLeapYear === "function";
        // Foundry's own year is not the one anybody reads. In this world the core calendar says
        // -66 where Calendaria says 1435, and putting -66 in the year field would be nonsense to
        // everyone but the parser. Show their reckoning, convert back when reading.
        let yearOffset = 0;
        for (const candidate of this._getCalendarApiCandidates()) {
            const offsets = this._getCalendarModuleOffsets(candidate.api);
            if (offsets) { yearOffset = offsets.year; break; }
        }
        return {
            year,
            yearOffset,
            displayYear: year + yearOffset,
            monthIndex: this._calendarNumber(now?.month) ?? 0,
            dayIndex: this._calendarNumber(now?.dayOfMonth ?? now?.day) ?? 0,
            months: months.map((month, index) => ({
                index,
                // Month names are i18n keys in every shipped calendar.
                name: month?.name ? this._localize(month.name, month.name) : `${index + 1}`,
                days: this._getCalendarMonthLength(month, year, leap ? calendar : null)
            }))
        };
    }

    _getCalendarMonthLength(month, year, calendarForLeap = null) {
        const normal = this._calendarNumber(month?.days);
        const leapDays = this._calendarNumber(month?.leapDays);
        let days = normal;
        if (leapDays !== null && calendarForLeap) {
            try {
                if (calendarForLeap.isLeapYear(year)) days = leapDays;
            } catch (_err) {
                // Calendar does not want to answer for this year -- the ordinary length will do.
            }
        }
        return Math.max(1, days ?? 1);
    }

    /**
     * How far a calendar module's reckoning is from Foundry's own. Harptos as shipped by
     * Calendaria has yearZero 1501, so the module says 1501 where the core calendar says 0, and
     * it counts months and days from one where the core counts from zero. Rather than hard-code
     * any of that, the offset is measured against "now", which both sides can describe.
     */
    _getCalendarModuleOffsets(api) {
        const calendar = game.time?.calendar;
        if (!api || typeof calendar?.timeToComponents !== "function") return null;
        let theirs = null;
        try {
            theirs = api.getCurrentDate?.() ?? api.currentDateTime?.() ?? api.currentDate?.() ?? api.getCurrentDateTime?.();
        } catch (_err) {
            return null;
        }
        const ours = calendar.timeToComponents(Number.isFinite(game.time?.worldTime) ? game.time.worldTime : 0);
        const theirYear = this._calendarNumber(theirs?.year);
        const theirMonth = this._calendarNumber(theirs?.month?.number ?? theirs?.month?.ordinal ?? theirs?.month);
        const theirDay = this._calendarNumber(theirs?.day ?? theirs?.dayOfMonth);
        const ourYear = this._calendarNumber(ours?.year);
        const ourMonth = this._calendarNumber(ours?.month);
        const ourDay = this._calendarNumber(ours?.dayOfMonth ?? ours?.day);
        if ([theirYear, theirMonth, theirDay, ourYear, ourMonth, ourDay].some(v => v === null)) return null;
        return { year: theirYear - ourYear, month: theirMonth - ourMonth, day: theirDay - ourDay };
    }

    /**
     * Describe an arbitrary game day the same way detectCurrentGameDate describes today, so a
     * hand-picked date carries a label and a sort key of exactly the same shape as an automatic
     * one. Takes Foundry's own components; asks the calendar module first.
     */
    _describeGameDateForComponents(components) {
        const calendar = game.time?.calendar;
        if (!components || !calendar) return null;

        for (const candidate of this._getCalendarApiCandidates()) {
            const offsets = this._getCalendarModuleOffsets(candidate.api);
            if (!offsets) continue;
            const theirDate = {
                year: this._calendarNumber(components.year) + offsets.year,
                month: this._calendarNumber(components.month) + offsets.month,
                day: this._calendarNumber(components.dayOfMonth ?? components.day) + offsets.day
            };
            const label = this._sanitizeCalendarLabel(this._formatWithCalendarModule(candidate.api, theirDate));
            if (!this._calendarLabelLooksUsable(label)) continue;
            // No time: the picker asks for a day, and midnight would be a claim nobody made.
            return { label, sort: this._getCalendarSort(theirDate), time: "", source: candidate.source };
        }

        const label = this._buildCalendarLabelFromComponents(components, calendar);
        if (!this._calendarLabelLooksUsable(label)) return null;
        return { label, sort: this._getCalendarSort(components), time: "", source: "foundry-calendar" };
    }

    /** Turn a picked year/month/day into a game date, via the calendar so festivals land right. */
    _describePickedGameDate(year, monthIndex, dayIndex) {
        const calendar = game.time?.calendar;
        if (!calendar) return null;
        try {
            const timestamp = calendar.componentsToTime({ year, month: monthIndex, dayOfMonth: dayIndex });
            return this._describeGameDateForComponents(calendar.timeToComponents(timestamp));
        } catch (_err) {
            return this._describeGameDateForComponents({ year, month: monthIndex, dayOfMonth: dayIndex });
        }
    }

    /**
     * The journal that holds the long-form recaps, next to the graph's own journal in the same
     * FANG folder. A separate entry rather than pages inside "FANG Graph": that one carries the
     * graph in a flag and warns against touching it, which is no place for what the table writes.
     */
    async _getChronicleJournal({ createIfMissing = false } = {}) {
        const name = this._localize("FANG.Journal.ChronicleName", "FANG Chronicle");
        let journal = game.journal.getName(name);
        if (journal || !createIfMissing || !game.user?.isGM) return journal ?? null;

        const folderName = this._localize("FANG.Journal.FolderName", "FANG - Do Not Delete");
        let folder = game.folders.find(f => f.name === folderName && f.type === "JournalEntry");
        if (!folder) folder = await Folder.create({ name: folderName, type: "JournalEntry", color: "#8b0000" });

        return JournalEntry.create({
            name,
            folder: folder?.id ?? null,
            ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER }
        });
    }

    /**
     * Open the recap page of an entry, creating it on first use.
     *
     * Players cannot create documents, so theirs is relayed to the GM, who creates the page,
     * hands its author ownership of it and sends the id back. From then on the player edits their
     * own recap in Foundry's journal editor without the graph's edit lock coming into it.
     */
    async _openRecapPage(entryId, { createIfMissing = true } = {}) {
        const entry = this._getHistoryStore().entries.find(item => item.id === entryId);
        if (!entry) return false;

        if (entry.recapPageId) {
            const journal = await this._getChronicleJournal();
            const page = journal?.pages?.get(entry.recapPageId);
            if (page) { journal.sheet.render(true, { pageId: page.id }); return true; }
            // The page was deleted outside FANG. Forget it rather than pointing at nothing.
            if (game.user?.isGM) await this._updateHistoryEntry(entryId, { recapPageId: null });
        }
        if (!createIfMissing) return false;

        if (!game.user?.isGM) {
            game.socket.emit("module.fang", { action: "playerRequestRecapPage", payload: { entryId, userId: game.user.id } });
            ui.notifications.info(this._localize("FANG.History.RecapRequested", "Asking the GM to create the page..."));
            return true;
        }

        const pageId = await this._createRecapPage(entry, entry.authorUserId || game.user.id);
        if (!pageId) return false;
        const journal = await this._getChronicleJournal();
        journal?.sheet?.render(true, { pageId });
        return true;
    }

    /**
     * Create the page for an entry and remember its id. Returns the page id. `content` is the
     * page's HTML when it is already written (an add-on writing for a player); without it the
     * page starts with the entry's player text.
     */
    async _createRecapPage(entry, ownerUserId = null, content = null) {
        if (!game.user?.isGM || !entry) return null;
        const journal = await this._getChronicleJournal({ createIfMissing: true });
        if (!journal) return null;

        const title = entry.title || this._localize("FANG.History.Untitled", "Untitled insight");
        const day = entry.gameDate?.label ? ` (${entry.gameDate.label})` : "";
        // The author owns their own recap; everyone else may read it, unless the entry is still
        // concealed (then nobody else, until it is revealed). The entry's own visibility still
        // decides whether the entry shows up in a player's chronicle at all.
        const ownership = { default: entry.concealed ? CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE : CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER };
        if (ownerUserId && game.users.get(ownerUserId) && !game.users.get(ownerUserId).isGM) {
            ownership[ownerUserId] = CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;
        }
        const page = await JournalEntryPage.create({
            name: `${title}${day}`,
            type: "text",
            ownership,
            text: { content: typeof content === "string"
                ? foundry.utils.cleanHTML(content)
                : (entry.playerText ? `<p>${this._escapeHtml(entry.playerText)}</p>` : "") }
        }, { parent: journal });
        if (!page) return null;
        await this._updateHistoryEntry(entry.id, { recapPageId: page.id });
        return page.id;
    }

    /**
     * Who may read the page of a recap follows its entry: nobody but the author and the GM
     * while it is concealed, everyone once it is revealed. Without this, revealing would show
     * the entry and keep its page shut, and concealing would leave the page open in Foundry's
     * journal for anyone who looks there.
     */
    async _syncRecapPageAccess(entry) {
        if (!game.user?.isGM || !entry?.recapPageId) return;
        const journal = await this._getChronicleJournal();
        const page = journal?.pages?.get(entry.recapPageId);
        if (!page) return;
        const wanted = entry.concealed ? CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE : CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER;
        if (page.ownership?.default !== wanted) await page.update({ "ownership.default": wanted });
    }

    /**
     * A player's recap page, written for them by the GM: made when it is missing, replaced
     * when it is theirs. A page the player does not own (the GM took it over) stays as it is,
     * just as the player could not change it in Foundry. Returns the page id or null.
     */
    async _writeRecapPage(entryId, html, userId) {
        if (!game.user?.isGM) return null;
        const entry = this._getHistoryStore().entries.find(item => item.id === entryId);
        const user = game.users.get(userId);
        if (!entry || !user) return null;
        const journal = await this._getChronicleJournal();
        const page = entry.recapPageId ? journal?.pages?.get(entry.recapPageId) : null;
        if (!page) return this._createRecapPage(entry, user.id, String(html ?? ""));
        if (!page.testUserPermission?.(user, "OWNER")) return null;
        await page.update({ "text.content": foundry.utils.cleanHTML(String(html ?? "")) });
        return page.id;
    }

    /**
     * Whose recap this is. A recap belongs to a character, not to a login, so the list is the
     * characters players actually have assigned; the graph's own nodes come along when the
     * character sits in it, because that is what lets the recap show up in the token's chronicle.
     * A GM writing on someone's behalf picks from the same list.
     */
    _getRecapAuthors({ user = game.user } = {}) {
        const gesehen = new Set();
        const liste = [];
        const nimm = (actor, benutzer) => {
            if (!actor || gesehen.has(actor.id)) return;
            gesehen.add(actor.id);
            liste.push({ actorId: actor.id, name: actor.name, userId: benutzer?.id ?? null });
        };

        if (user?.isGM) for (const u of game.users) { if (!u.isGM) nimm(u.character, u); }
        else nimm(user?.character, user);

        // Nobody has a character assigned: fall back to the person, so the field is never empty.
        if (!liste.length) liste.push({ actorId: null, name: user?.name || "", userId: user?.id ?? null });
        return liste;
    }

    /**
     * The calendar module in use decides what a game date looks like: its label and its sort
     * key. Entries written under another one (Seasons & Stars before Calendaria, say) or by
     * hand carry keys of their own, and a key of another kind does not sort against the
     * calendar's: Seasons & Stars numbered Eleasis as month 8, Calendaria as month 11, and a
     * new journey landed before everything else. So those entries are rewritten once into the
     * calendar's own format, read from their label ("14. Eleasis 1490 DR"). What they said
     * before stays in `payload.gameDateBefore`. An entry whose label names no month of the
     * calendar is left as it is.
     *
     * @returns {Promise<{converted:number, skipped:number}>}
     */
    /** The source the calendar in use writes game dates under, or null without one. */
    _calendarDateSource() {
        const source = this.detectCurrentGameDate?.()?.source;
        return source && !["manual", "real-time", "real", "last-used", "chronicle"].includes(source) ? source : null;
    }

    /**
     * One game date in the calendar's own format, read from its label ("14. Eleasis 1490 DR"),
     * or null when there is no calendar or the label names none of its months. A date that
     * is already the calendar's comes back as it is.
     */
    _toCalendarDate(gameDate) {
        if (!gameDate?.label) return null;
        const source = this._calendarDateSource();
        if (!source) return null;
        if (gameDate.source === source && gameDate.sort) return gameDate;
        const calendar = game.time?.calendar;
        const months = calendar?.months?.values;
        if (!Array.isArray(months)) return null;
        const yearZero = Number(calendar?.years?.yearZero ?? 0);
        const match = String(gameDate.label).match(/(\d{1,3})\.?\s+([^\d\s,.][^\d,]*?)[.,]?\s+(-?\d{1,6})/);
        if (!match) return null;
        const wanted = match[2].trim().toLowerCase();
        const month = months.findIndex(m => {
            const name = String(game.i18n.localize(m.name ?? "")).trim().toLowerCase();
            const abbr = String(m.abbreviation ?? "").trim().toLowerCase();
            return name === wanted || (abbr && abbr === wanted);
        });
        if (month < 0) return null;
        const described = this._describeGameDateForComponents({ year: Number(match[3]) - yearZero, month, dayOfMonth: Number(match[1]) - 1 });
        if (!described?.sort) return null;
        return { ...described, time: String(gameDate.time || described.time || "") };
    }

    async convertGameDatesToCalendar() {
        const none = { converted: 0, skipped: 0 };
        if (!game.user?.isGM) return none;
        const source = this._calendarDateSource();
        if (!source) return none;
        const convert = (gameDate) => this._toCalendarDate(gameDate);
        const last = game.settings.get("fang", "historyLastGameDate");
        const lastConverted = last?.label && last.source !== source ? convert(last) : null;
        if (lastConverted) await game.settings.set("fang", "historyLastGameDate", lastConverted);
        const store = this._getHistoryStore();
        let converted = 0, skipped = 0;
        for (const entry of store.entries) {
            let changed = false;
            for (const field of ["gameDate", "knownSince"]) {
                const date = entry[field];
                if (!date?.label || date.source === source) continue;
                const next = convert(date);
                if (!next) { skipped++; continue; }
                entry.payload = { ...(entry.payload ?? {}), [`${field}Before`]: { ...date } };
                entry[field] = next;
                changed = true;
            }
            if (changed) converted++;
        }
        if (converted) await this._saveHistoryStore(store);
        return { converted, skipped };
    }

    _getKnownGameDays({ user = game.user } = {}) {
        const days = [];
        const seen = new Set();
        for (const entry of this._getHistoryEntriesForUser({ user })) {
            const label = entry.gameDate?.label;
            if (!label || seen.has(label)) continue;
            seen.add(label);
            days.push({ label, sort: String(entry.gameDate?.sort || ""), source: String(entry.gameDate?.source || "manual") });
        }
        return days;
    }

    _getHistoryCategories() {
        return [
            { kind: "encounter", icon: "fa-handshake", label: this._localize("FANG.History.Categories.Encounter", "Encounter") },
            { kind: "insight", icon: "fa-lightbulb", label: this._localize("FANG.History.Categories.Insight", "Insight") },
            { kind: "flashback", icon: "fa-clock-rotate-left", label: this._localize("FANG.History.Categories.Flashback", "Flashback") },
            { kind: "quest", icon: "fa-scroll", label: this._localize("FANG.History.Categories.Quest", "Quest") },
            { kind: "relationship", icon: "fa-link", label: this._localize("FANG.History.Categories.Relationship", "Relationship") },
            { kind: "faction", icon: "fa-users", label: this._localize("FANG.History.Categories.Faction", "Faction") },
            { kind: "note", icon: "fa-feather", label: this._localize("FANG.History.Categories.Note", "Note") }
        ];
    }

    _getHistoryCategory(kind) {
        return this._getHistoryCategories().find(category => category.kind === kind) || this._getHistoryCategories().find(category => category.kind === "insight");
    }

    /**
     * What may be chosen by hand when writing an entry.
     *
     * "flashback" is the session recap: it belongs to a character and its text lives on a journal
     * page. That is what the kind means, and the form asks whose recap it is, so the meaning holds
     * whoever fills the form in. It was briefly hidden from the GM on the reading that the kind
     * was "for players" -- which took away the one case that needs a GM most, writing up the
     * session for someone who was not there.
     */
    _getManualHistoryCategories() {
        return this._getHistoryCategories().filter(category => ["encounter", "insight", "flashback", "note"].includes(category.kind));
    }

    _getHistoryType(type) {
        return String(type || "manual");
    }

    _canCreateHistoryEntry(silent = false) {
        if (game.user?.isGM) return true;
        if (!game.settings.get("fang", "playerChronicle")) return false;

        const monitorName = String(game.settings.get("fang", "monitorDisplayName") || "").toLowerCase();
        const isMonitor = monitorName && String(game.user?.name || "").toLowerCase().includes(monitorName);
        if (isMonitor) return false;

        const gmOnline = Array.from(game.users || []).some(user => user?.isGM && user?.active);
        if (!gmOnline && !silent) {
            ui.notifications.warn(game.i18n.localize("FANG.Messages.WarnNoGMOnline"));
        }
        return gmOnline;
    }

    _canEditHistoryEntry(entry, user = game.user) {
        const normalized = this._normalizeHistoryEntry(entry);
        if (!normalized) return false;
        if (user?.isGM) return true;
        return normalized.visibility === "players" && normalized.editableByPlayers !== false;
    }

    _getHistoryPlayerNodeName(node) {
        if (!node) return this._localize("FANG.Dropdowns.Unknown", "Unknown");
        if (node.hidden) return node.displayName || this._localize("FANG.Dropdowns.Unknown", "Unknown");
        return node.name || this._localize("FANG.Dropdowns.Unknown", "Unknown");
    }

    /**
     * The place a journey went to, when an entry is one and this user knows the place. Such an
     * entry is shown with the place in front, not with whichever traveller happened to be
     * listed first: that read as if that character had written it.
     */
    _historyEntryPlace(entry, user = game.user) {
        const to = entry?.payload?.location?.to;
        if (!to || !Array.isArray(entry.payload.travellers) || !entry.payload.travellers.length) return null;
        const zone = this._zoneById(to);
        return zone && this._canUserSeeZone(zone, user) ? zone : null;
    }

    /** The cut of a chronicle entry's picture, the same as its node shows. */
    _getHistoryEntryImageStyle(entry, user = game.user) {
        const nodeRef = entry.refs?.find(ref => ref.type === "node");
        const node = nodeRef ? this.graphData.nodes.find(n => n.id === nodeRef.id) : null;
        if (!node || this._isNodeHiddenForUser(node, user)) return "";
        return this.nodeImageStyle(node);
    }

    _getHistoryEntryImage(entry, user = game.user) {
        const nodeRef = entry.refs?.find(ref => ref.type === "node");
        const node = nodeRef ? this.graphData.nodes.find(n => n.id === nodeRef.id) : null;
        if (!node) return FANG_DEFAULT_PLACEHOLDER_IMG;
        return this._isNodeHiddenForUser(node, user) ? FANG_DEFAULT_PLACEHOLDER_IMG : this._getNodeImageSource(node);
    }

    _normalizeGameDate(gameDate = {}) {
        if (typeof gameDate === "string") {
            const label = gameDate || this._localize("FANG.History.UnknownDate", "Unscheduled");
            return {
                label,
                sort: "",
                source: "manual"
            };
        }
        const label = String(gameDate?.label || this._localize("FANG.History.UnknownDate", "Unscheduled"));
        return {
            label,
            sort: String(gameDate?.sort || ""),
            // Time of day, "HH:MM", empty when the calendar could not say or nobody chose one.
            // Entries keep the hour they were written at, which is what orders a busy day.
            time: /^\d{1,2}:\d{2}$/.test(String(gameDate?.time || "")) ? String(gameDate.time) : "",
            source: String(gameDate?.source || "manual")
        };
    }

    _calendarNumber(value) {
        if (value === null || value === undefined) return null;
        if (typeof value === "number" && Number.isFinite(value)) return value;
        const match = String(value).match(/-?\d+/);
        return match ? Number(match[0]) : null;
    }

    _formatCalendarTime(dateLike) {
        if (!dateLike || typeof dateLike !== "object") return "";
        const displayTime = typeof dateLike.display?.time === "string" ? dateLike.display.time.trim() : "";
        if (displayTime && /^\d{1,2}:\d{2}/.test(displayTime)) return displayTime;
        const time = dateLike.time && typeof dateLike.time === "object" ? dateLike.time : dateLike;
        const hour = this._calendarNumber(time.hour ?? time.hours);
        const minute = this._calendarNumber(time.minute ?? time.minutes);
        if (hour === null || minute === null) return "";
        return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    }

    _getCalendarMonthName(dateLike, api = null) {
        const direct = dateLike?.display?.monthName
            || dateLike?.monthName
            || dateLike?.month?.name
            || dateLike?.month?.label
            || dateLike?.month?.display;
        if (typeof direct === "string" && direct.trim()) return direct.trim();

        const monthValue = this._calendarNumber(dateLike?.month?.number ?? dateLike?.month?.value ?? dateLike?.month?.index ?? dateLike?.month);
        if (monthValue === null || !api || typeof api.getMonthNames !== "function") return "";
        try {
            const names = api.getMonthNames();
            if (!Array.isArray(names)) return "";
            const oneBased = names[monthValue - 1];
            const zeroBased = names[monthValue];
            return String(oneBased || zeroBased || "").trim();
        } catch (_err) {
            return "";
        }
    }

    _extractCalendarEra(formatted = "") {
        const match = String(formatted).trim().match(/\s([A-ZÄÖÜ]{2,8})$/);
        return match ? match[1] : "";
    }

    _sanitizeCalendarLabel(label) {
        return String(label || "")
            .trim()
            .replace(/^\s*\d+\s+day,\s*/i, "")
            .replace(/\b(\d+)(st|nd|rd|th)\b/gi, "$1.")
            .replace(/\s+/g, " ");
    }

    _formatCalendarDateObject(dateLike, api = null, formatted = "") {
        if (!dateLike || typeof dateLike !== "object") return null;
        const day = this._calendarNumber(dateLike.day ?? dateLike.dayOfMonth ?? dateLike.display?.day ?? dateLike.date?.day);
        const year = this._calendarNumber(dateLike.year ?? dateLike.y ?? dateLike.display?.year ?? dateLike.date?.year);
        const monthName = this._getCalendarMonthName(dateLike, api);
        const monthNumber = this._calendarNumber(dateLike.month?.number ?? dateLike.month?.value ?? dateLike.month?.index ?? dateLike.month);
        const era = dateLike.era?.abbreviation || dateLike.era?.name || dateLike.yearSuffix || dateLike.display?.yearSuffix || this._extractCalendarEra(formatted);
        if (day !== null && year !== null && (monthName || monthNumber !== null)) {
            const dateLabel = monthName
                ? `${day}. ${monthName} ${year}${era ? ` ${era}` : ""}`
                : `${day}.${monthNumber}.${year}${era ? ` ${era}` : ""}`;
            return dateLabel;
        }

        const fallback = [
            dateLike.display?.date,
            dateLike.display?.long,
            dateLike.display?.full,
            dateLike.display,
            dateLike.label,
            dateLike.formatted,
            dateLike.date,
            dateLike.dateString,
            formatted
        ].find(value => typeof value === "string" && value.trim());
        const sanitized = this._sanitizeCalendarLabel(fallback);
        return sanitized || null;
    }

    _safeCalendarFormat(calendar, timestamp, formatter) {
        try {
            const value = calendar.format(timestamp, formatter, { includeTime: false });
            return typeof value === "string" ? value.trim() : "";
        } catch (_err) {
            return "";
        }
    }

    /** "0000-04-11 00:00:00" -> "0000-04-11". The timestamp formatter ignores includeTime. */
    _stripClockFromLabel(label) {
        return String(label || "").replace(/[s,]+d{1,2}:d{2}(:d{2})?$/, "").trim();
    }

    /**
     * Assemble "11. April 0" from Foundry's TimeComponents when the calendar offers no readable
     * formatter. Month and dayOfMonth are zero-based there, and month names are i18n keys.
     */
    _buildCalendarLabelFromComponents(components, calendar) {
        if (!components || typeof components !== "object") return "";
        const year = this._calendarNumber(components.year);
        const monthIndex = this._calendarNumber(components.month);
        const dayIndex = this._calendarNumber(components.dayOfMonth ?? components.day);
        if (year === null || monthIndex === null || dayIndex === null) return "";
        const months = calendar?.months?.values ?? calendar?.months;
        const rawName = Array.isArray(months) ? (months[monthIndex]?.name || months[monthIndex]?.abbreviation || "") : "";
        const monthName = rawName ? this._localize(rawName, rawName) : "";
        return monthName
            ? `${dayIndex + 1}. ${monthName} ${year}`
            : `${dayIndex + 1}.${monthIndex + 1}.${year}`;
    }

    _getCalendarSort(dateLike) {
        if (!dateLike || typeof dateLike !== "object") return "";
        const year = this._calendarNumber(dateLike.year ?? dateLike.y);
        const monthValue = this._calendarNumber(dateLike.month?.number ?? dateLike.month?.value ?? dateLike.month?.index ?? dateLike.month);
        // Foundry's TimeComponents carries BOTH fields: "day" is the day of the YEAR, "dayOfMonth" the
        // day within the month. Reading "day" first produced keys like "000000-03-100" for day 100,
        // which sorts before "000000-03-99" as a string. Calendar modules only ever send "day", so
        // prefer dayOfMonth whenever both are present.
        const hasBothDayFields = dateLike.dayOfMonth !== undefined && dateLike.day !== undefined;
        const day = this._calendarNumber(hasBothDayFields ? dateLike.dayOfMonth : (dateLike.day ?? dateLike.dayOfMonth ?? dateLike.date?.day));
        if (year === null || monthValue === null || day === null) return "";
        const month = Number(monthValue) + (dateLike.month?.index !== undefined ? 1 : 0);
        // Three digits for the day so that a day-of-year value still compares numerically.
        //
        // Negative years happen: a calendar module carries the campaign epoch, so a world whose
        // module FANG does not know falls back to Foundry's own reckoning, where the present can
        // sit before year zero. Padding the absolute value reverses them -- "-000009" sorts before
        // "-000066", making year -9 look older than -66. The complement restores the order, and
        // leaves every non-negative key byte-for-byte what it was, so existing entries still
        // interleave correctly.
        const yearKey = year < 0 ? `-${String(999999 + year).padStart(6, "0")}` : String(year).padStart(6, "0");
        return `${yearKey}-${String(month).padStart(3, "0")}-${String(day).padStart(3, "0")}`;
    }

    _calendarLabelLooksUsable(label) {
        if (!label || typeof label !== "string") return false;
        const normalized = label.trim().toLowerCase();
        if (!normalized) return false;
        return !["world time", "world day", "welttag"].some(token => normalized.includes(token));
    }

    _getCalendarApiCandidates() {
        const candidates = [
            { source: "seasons-stars", api: game.seasonsStars?.integration?.api },
            { source: "seasons-stars", api: game.seasonsStars?.api },
            { source: "calendaria", api: globalThis.CALENDARIA?.api || game.modules.get("calendaria")?.api },
            { source: "simple-calendar", api: globalThis.SimpleCalendar?.api },
            { source: "simple-calendar", api: game.modules.get("foundryvtt-simple-calendar")?.api },
            { source: "simple-calendar", api: game.modules.get("simple-calendar")?.api },
            { source: "simple-calendar", api: game.modules.get("simple-calendar-compat")?.api },
            { source: "simple-calendar", api: game.modules.get("simple-calendar-reborn")?.api }
        ];
        return candidates.filter(candidate => candidate.api && typeof candidate.api === "object");
    }

    /**
     * Ask a calendar module to render a date. Each module wants its own arguments -- Calendaria's
     * formatDate takes a token string and turns an options object into "n.replace is not a
     * function", while others expect exactly that object. A module that refuses one call must not
     * cost us the date entirely, so every attempt stands on its own and the no-argument form (the
     * module's own default rendering) is tried first.
     */
    _formatWithCalendarModule(api, dateLike) {
        if (!api || !dateLike) return "";
        const attempts = [
            () => api.formatDate(dateLike),
            () => api.formatDate(dateLike, { includeTime: false, format: "long" }),
            () => api.formatDateTime(dateLike)
        ];
        for (const attempt of attempts) {
            try {
                const value = attempt();
                if (typeof value === "string" && value.trim()) return value.trim();
            } catch (_err) {
                // Next shape.
            }
        }
        return "";
    }

    _detectCalendarApiGameDate() {
        const timestamp = Number.isFinite(game.time?.worldTime) ? game.time.worldTime : 0;
        for (const candidate of this._getCalendarApiCandidates()) {
            const api = candidate.api;
            try {
                const apiTimestamp = typeof api.timestamp === "function" ? api.timestamp() : timestamp;
                const dateLike = api.getCurrentDate?.()
                    || api.currentDateTime?.()
                    || api.currentDate?.()
                    || api.getCurrentDateTime?.()
                    || (typeof api.worldTimeToDate === "function" ? api.worldTimeToDate(timestamp) : null)
                    || (typeof api.timestampToDate === "function" && Number.isFinite(apiTimestamp) ? api.timestampToDate(apiTimestamp) : null);
                const formatted = this._formatWithCalendarModule(api, dateLike);
                const built = this._formatCalendarDateObject(dateLike, api, formatted);
                // Three sources, in order of trust. A label we assembled ourselves is best -- but
                // only when it carries a month NAME; without one it degrades to "1.1.1501", and the
                // module's own rendering ("1 Hammer, 1501") is plainly better than that.
                const label = built && /\p{L}/u.test(built)
                    ? built
                    : (this._calendarLabelLooksUsable(formatted) ? this._sanitizeCalendarLabel(formatted) : built);
                if (!this._calendarLabelLooksUsable(label)) continue;
                return {
                    label,
                    sort: this._getCalendarSort(dateLike),
                    time: this._formatCalendarTime(dateLike),
                    source: candidate.source
                };
            } catch (err) {
                console.warn(`FANG | Calendar date detection failed for ${candidate.source}`, err);
            }
        }
        return null;
    }

    _detectFoundryCalendarGameDate() {
        const calendar = game.time?.calendar;
        if (!calendar || typeof calendar.format !== "function") return null;
        try {
            const timestamp = Number.isFinite(game.time?.worldTime) ? game.time.worldTime : undefined;
            const components = typeof calendar.timeToComponents === "function" ? calendar.timeToComponents(timestamp) : null;
            // Foundry resolves a formatter name either from CONFIG.time.formatters or from a static
            // method on the calendar class. The base class registers only "timestamp", "duration" and
            // "ago" -- and "timestamp" renders a machine string like "0000-04-11 00:00:00" that also
            // ignores includeTime. Systems add readable ones (dnd5e ships formatMonthDayYear), so try
            // those first, then build the label from the components, and keep the timestamp last.
            const label = ["formatMonthDayYear", "formatMonthDay", "date"]
                .map(formatter => this._safeCalendarFormat(calendar, timestamp, formatter))
                .find(value => this._calendarLabelLooksUsable(value))
                || this._buildCalendarLabelFromComponents(components, calendar)
                || this._stripClockFromLabel(this._safeCalendarFormat(calendar, timestamp, "timestamp"));
            if (!this._calendarLabelLooksUsable(label)) return null;
            return {
                label,
                sort: this._getCalendarSort(components),
                time: this._formatCalendarTime(components),
                source: "foundry-calendar"
            };
        } catch (err) {
            console.warn("FANG | Foundry calendar date detection failed", err);
            return null;
        }
    }

    detectCurrentGameDate() {
        const moduleCalendarDate = this._detectCalendarApiGameDate();
        if (moduleCalendarDate?.label) return moduleCalendarDate;

        const foundryCalendarDate = this._detectFoundryCalendarGameDate();
        if (foundryCalendarDate?.label) return foundryCalendarDate;

        const lastDate = this._normalizeGameDate(game.settings.get("fang", "historyLastGameDate"));
        if (lastDate?.label && lastDate.label !== this._localize("FANG.History.UnknownDate", "Unscheduled")) {
            return { ...lastDate, source: "last-used" };
        }

        // Nothing calendrical anywhere: fall back to the real date. A world without a calendar
        // still deserves entries that order themselves and carry something a reader can place --
        // "Unscheduled" on every single one tells nobody anything.
        return this._describeRealWorldDate(new Date());
    }

    /**
     * Describe a real-world date the way a game date is described, so both kinds travel through
     * the same store, sort with the same comparison and render in the same places.
     */
    /** "YYYY-MM-DD" for an <input type="date">, in local time rather than UTC. */
    _toDateInputValue(date) {
        const when = date instanceof Date && !Number.isNaN(date.valueOf()) ? date : new Date();
        const pad = (value) => String(value).padStart(2, "0");
        return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
    }

    _describeRealWorldDate(date) {
        const when = date instanceof Date && !Number.isNaN(date.valueOf()) ? date : new Date();
        const pad = (value, width) => String(value).padStart(width, "0");
        let label = "";
        try {
            label = new Intl.DateTimeFormat(game.i18n?.lang || undefined, { dateStyle: "long" }).format(when);
        } catch (_err) {
            label = `${when.getFullYear()}-${pad(when.getMonth() + 1, 2)}-${pad(when.getDate(), 2)}`;
        }
        return {
            label,
            // Same 6-3-3 shape as a game date, so the chronicle's ordering needs no special case.
            sort: `${pad(when.getFullYear(), 6)}-${pad(when.getMonth() + 1, 3)}-${pad(when.getDate(), 3)}`,
            time: `${pad(when.getHours(), 2)}:${pad(when.getMinutes(), 2)}`,
            source: "real-time"
        };
    }

    _getHistoryStore() {
        const rawStore = game.settings.get("fang", "history");
        const store = rawStore && typeof rawStore === "object" ? foundry.utils.duplicate(rawStore) : {};
        store.schemaVersion = Number.isFinite(store.schemaVersion) ? store.schemaVersion : 1;
        store.entries = Array.isArray(store.entries) ? store.entries.map(entry => this._normalizeHistoryEntry(entry)).filter(Boolean) : [];
        return store;
    }

    _normalizeHistoryEntry(entry = {}) {
        if (!entry || typeof entry !== "object") return null;
        const refs = Array.isArray(entry.refs) ? entry.refs
            .filter(ref => ref && typeof ref === "object" && ref.type && ref.id)
            .map(ref => ({ type: String(ref.type), id: String(ref.id) }))
            : [];
        return {
            schemaVersion: Number.isFinite(entry.schemaVersion) ? entry.schemaVersion : 1,
            id: entry.id || foundry.utils.randomID(16),
            origin: entry.origin === "auto" ? "auto" : "manual",
            type: this._getHistoryType(entry.type || (entry.origin === "auto" ? "auto" : "manual")),
            kind: this._getHistoryCategory(entry.kind || entry.type || "insight")?.kind || "insight",
            createdAt: entry.createdAt || new Date().toISOString(),
            updatedAt: entry.updatedAt || entry.createdAt || null,
            orderKey: String(entry.orderKey || entry.createdAt || ""),
            authorUserId: entry.authorUserId || null,
            authorName: entry.authorName || "",
            gameDate: this._normalizeGameDate(entry.gameDate || {
                label: entry.gameDateLabel,
                sort: entry.gameDateSort,
                source: "manual"
            }),
            visibility: entry.visibility === "players" ? "players" : "gm",
            title: String(entry.title || ""),
            playerText: String(entry.playerText || entry.text || ""),
            gmText: String(entry.gmText || ""),
            editableByPlayers: entry.editableByPlayers !== false,
            // When the group learned of it, if that is not the day it happened. The entry still
            // belongs to the day of the event -- this only records that it was a revelation.
            knownSince: entry.knownSince?.label ? this._normalizeGameDate(entry.knownSince) : null,
            // Id of the journal page holding the long form of this entry, if it has one.
            // A recap is prose, and prose does not belong in a world setting that is rewritten
            // and broadcast in full every time a token appears.
            recapPageId: entry.recapPageId ? String(entry.recapPageId) : null,
            // Actors (id or "Actor.<id>") whose owners alone read the entry, besides the GM.
            // Empty means every player who may read player entries. Written for the entries
            // of a personal quest, whose completion used to reach every player.
            onlyFor: Array.isArray(entry.onlyFor) ? [...new Set(entry.onlyFor.filter(a => typeof a === "string" && a))] : [],
            // Concealed: already in the chronicle, but read only by its author and the GM until
            // it is revealed. For a recap a player writes ahead and shows later.
            concealed: entry.concealed === true,
            refs,
            payload: entry.payload && typeof entry.payload === "object" ? foundry.utils.duplicate(entry.payload) : {}
        };
    }

    _getHistoryEntriesForUser({ nodeId = null, user = game.user } = {}) {
        if (nodeId) {
            const scopedNode = this.graphData.nodes.find(node => node.id === nodeId);
            if (!this._canUserSeeNode(scopedNode, user)) return [];
        }

        return this._getHistoryStore().entries
            .filter(entry => !nodeId || entry.refs.some(ref => ref.type === "node" && ref.id === nodeId))
            .map(entry => this._getHistoryEntryForUser(entry, user))
            .filter(Boolean)
            .sort((a, b) => {
                // The chronicle is ordered by GAME day, newest first -- not by the real-world moment
                // the entry was typed. Anything typed up later still lands on its own day.
                const aSort = String(a.gameDate?.sort || "");
                const bSort = String(b.gameDate?.sort || "");
                if (aSort !== bSort) {
                    // Undated entries collect at the end rather than jumping to the top.
                    if (!aSort) return 1;
                    if (!bSort) return -1;
                    return bSort.localeCompare(aSort);
                }
                if (!aSort) {
                    // Without a sortable date, at least keep entries of the same label together.
                    const labelCompare = String(a.gameDate?.label || "").localeCompare(String(b.gameDate?.label || ""));
                    if (labelCompare) return labelCompare;
                }
                // Same game day: the later hour comes first. Entries without a time fall back to
                // the order they were written in, and sort after the ones that have one.
                const aTime = String(a.gameDate?.time || "");
                const bTime = String(b.gameDate?.time || "");
                if (aTime !== bTime) {
                    if (!aTime) return 1;
                    if (!bTime) return -1;
                    return bTime.padStart(5, "0").localeCompare(aTime.padStart(5, "0"));
                }
                const orderCompare = String(b.orderKey || b.createdAt).localeCompare(String(a.orderKey || a.createdAt));
                if (orderCompare) return orderCompare;
                return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
            });
    }

    _getHistoryEntryForUser(entry, user = game.user) {
        const normalized = this._normalizeHistoryEntry(entry);
        if (!normalized) return null;
        if (!user?.isGM && normalized.visibility !== "players") return null;
        if (!user?.isGM && !fangView.entryAudienceAllows(normalized, this._viewUser(user))) return null;
        if (!user?.isGM && !fangView.entryConcealAllows(normalized, user)) return null;
        // An add-on may say no for a player, e.g. FANG Premium for the entries of a quest
        // the player does not know.
        if (!user?.isGM && Hooks.call("fang.historyEntryVisible", normalized, user) === false) return null;
        const isGM = !!user?.isGM;
        const playerText = String(normalized.playerText || "").trim();
        const gmText = String(normalized.gmText || "").trim();
        // GM sees BOTH player and GM text side-by-side. Players see only the player text.
        const displayText = playerText;
        const displayGmText = isGM ? gmText : "";
        // An entry has to show something, or it is a blank line in the log. Text was the only
        // thing that counted until recaps arrived: those deliberately carry no player text,
        // because their content sits on a journal page - so they vanished from every chronicle
        // the moment the teaser field was dropped. A heading, or a page to open, is enough.
        const zeigtEtwas = playerText || (isGM && gmText) || normalized.recapPageId || normalized.title;
        if (!zeigtEtwas) return null;
        const displayRefs = this._getHistoryDisplayRefs(normalized, user);
        if (!isGM && normalized.refs.some(ref => ref.type === "node") && !displayRefs.some(ref => ref.type === "node")) return null;
        return {
            ...normalized,
            // A player's copy carries no GM text at all, not just an empty display field:
            // whatever hands this object on (an add-on, view.forUser) must not leak it.
            gmText: isGM ? normalized.gmText : "",
            displayText,
            displayGmText,
            displayRefs
        };
    }

    /**
     * A user as fang-view.mjs knows one: id, name, GM or not, and the actors they own.
     * Worked out once per moment, because a chronicle asks for every entry.
     */
    _viewUser(user = game.user) {
        const now = Date.now();
        const cache = this._viewUserCache;
        if (cache?.id === user?.id && now - cache.at < 250) return cache.value;
        const value = {
            id: user?.id ?? null,
            name: user?.name ?? "",
            isGM: !!user?.isGM,
            ownedActorIds: user?.isGM ? [] : (game.actors?.filter(a => a.testUserPermission?.(user, "OWNER")) ?? []).map(a => a.id)
        };
        this._viewUserCache = { id: user?.id, at: now, value };
        return value;
    }

    _getHistoryDisplayRefs(entry, user = game.user) {
        return entry.refs.map(ref => {
            if (ref.type === "node") {
                const node = this.graphData.nodes.find(n => n.id === ref.id);
                if (!node || !this._canUserSeeNode(node, user)) return null;
                return {
                    ...ref,
                    label: this._getSafeNodeName(node, user),
                    canFocus: this._canUserSeeNode(node, user) && !this._isNodeHiddenForUser(node, user)
                };
            }
            if (ref.type === "faction") {
                const faction = this.graphData.factions.find(f => f.id === ref.id);
                if (!faction || (!user?.isGM && faction.playerVisible === false)) return null;
                return { ...ref, label: faction.name || this._localize("FANG.History.Faction", "Faction"), canFocus: false };
            }
            if (ref.type === "journal" || ref.type === "quest") {
                return { ...ref, label: this._localize("FANG.UI.Quests", "Quests"), canFocus: false };
            }
            return { ...ref, label: ref.id, canFocus: false };
        }).filter(Boolean);
    }

    async _saveHistoryStore(store) {
        if (!game.user?.isGM) return false;
        const normalized = {
            schemaVersion: 1,
            entries: Array.isArray(store?.entries) ? store.entries.map(entry => this._normalizeHistoryEntry(entry)).filter(Boolean) : []
        };
        await game.settings.set("fang", "history", normalized);
        return true;
    }

    async _createHistoryEntry({ node = null, refs = null, title, playerText, gmText, gameDate, knownSince = null, kind, visibility, origin = "manual", type = "manual", editableByPlayers = true, authorUserId = null, authorName = "", recapPageId = null, payload = null, notifyAuthor = true, onlyFor = null, recapContent = null, concealed = false }) {
        if (!game.user?.isGM) {
            if (!this._canCreateHistoryEntry(false)) return false;
            game.socket.emit("module.fang", {
                action: "playerCreateHistoryEntry",
                payload: {
                    nodeId: node?.id || null,
                    refs,
                    title,
                    playerText,
                    gameDate,
                    knownSince,
                    kind,
                    origin,
                    type,
                    editableByPlayers,
                    authorUserId: game.user.id,
                    authorName: game.user.name,
                    // The entry's own free-form bag (add-ons use it, e.g. a location tag),
                    // riding along inside the socket message's own payload wrapper.
                    entryPayload: payload,
                    onlyFor,
                    concealed: concealed === true
                }
            });
            ui.notifications.info(this._localize("FANG.History.PlayerSubmitted", "Event submitted."));
            return true;
        }

        const store = this._getHistoryStore();
        // Whatever form a date came in (typed by hand, taken from an older entry, handed in
        // by a macro or a tool), it is stored the calendar's way.
        const normalizedGameDate = this._normalizeGameDate(this._toCalendarDate(gameDate) ?? gameDate);
        if (knownSince?.label) knownSince = this._toCalendarDate(knownSince) ?? knownSince;
        if (normalizedGameDate.source === "manual" && normalizedGameDate.label && normalizedGameDate.label !== this._localize("FANG.History.UnknownDate", "Unscheduled")) {
            await game.settings.set("fang", "historyLastGameDate", {
                label: normalizedGameDate.label,
                sort: normalizedGameDate.sort || normalizedGameDate.label,
                source: "manual"
            });
        }
        const entryRefs = Array.isArray(refs)
            ? refs.filter(ref => ref?.type && ref?.id).map(ref => ({ type: String(ref.type), id: String(ref.id) }))
            : (node?.id ? [{ type: "node", id: node.id }] : []);
        const createdAt = new Date().toISOString();
        const neueId = foundry.utils.randomID(16);
        store.entries.push(this._normalizeHistoryEntry({
            id: neueId,
            origin: origin === "auto" ? "auto" : "manual",
            type,
            kind: this._getHistoryCategory(kind)?.kind || "insight",
            createdAt,
            orderKey: createdAt,
            authorUserId: authorUserId || game.user.id,
            authorName: authorName || game.user.name,
            gameDate: normalizedGameDate,
            knownSince,
            recapPageId,
            visibility: visibility === "players" ? "players" : "gm",
            title,
            playerText,
            gmText,
            editableByPlayers,
            refs: entryRefs,
            onlyFor: Array.isArray(onlyFor) ? onlyFor : [],
            concealed: concealed === true,
            payload: (payload && typeof payload === "object") ? payload : {}
        }));
        if (!await this._saveHistoryStore(store)) return false;

        // A recap is the one kind whose real content lives on a journal page, so the page is
        // made together with the entry rather than waiting for someone to find a button later.
        // Its author owns it, which is what lets a player write their own without the graph's
        // edit lock; when the entry came in over the socket we tell them where it is.
        if (this._getHistoryCategory(kind)?.kind === "flashback") {
            const gespeichert = this._getHistoryStore().entries.find(item => item.id === neueId);
            const verfasser = authorUserId || game.user.id;
            const pageId = gespeichert ? await this._createRecapPage(gespeichert, verfasser, recapContent) : null;
            // The player who asked for a recap gets its page opened; one the GM wrote on their
            // behalf does not pop up on their screen in the middle of a session.
            if (pageId && verfasser !== game.user.id && notifyAuthor) {
                game.socket.emit("module.fang", { action: "recapPageReady", payload: { entryId: neueId, userId: verfasser, pageId } });
            }
        }
        Hooks.callAll("fang.historyEntryCreated", this, this._getHistoryStore().entries.find(e => e.id === neueId) ?? { id: neueId });
        return neueId;
    }

    async _deleteHistoryEntry(entryId) {
        if (!game.user?.isGM || !entryId) return false;
        const store = this._getHistoryStore();
        const before = store.entries.length;
        store.entries = store.entries.filter(entry => entry.id !== entryId);
        if (store.entries.length === before) return false;
        return this._saveHistoryStore(store);
    }

    async _updateHistoryEntry(entryId, patch = {}) {
        if (!entryId) return false;
        if (!game.user?.isGM) {
            game.socket.emit("module.fang", {
                action: "playerUpdateHistoryEntry",
                payload: {
                    entryId,
                    title: patch.title,
                    playerText: patch.playerText,
                    concealed: typeof patch.concealed === "boolean" ? patch.concealed : undefined,
                    authorUserId: game.user.id,
                    authorName: game.user.name
                }
            });
            // Nur Verdecken oder Aufdecken ist keine Einreichung; das Auge zeigt das Ergebnis selbst.
            const onlyConcealment = patch.title === undefined && patch.playerText === undefined;
            if (!onlyConcealment) ui.notifications.info(this._localize("FANG.History.PlayerSubmitted", "Event submitted."));
            return true;
        }
        const store = this._getHistoryStore();
        const index = store.entries.findIndex(entry => entry.id === entryId);
        if (index === -1) return false;
        const current = store.entries[index];
        if (patch.gameDate?.label) patch = { ...patch, gameDate: this._toCalendarDate(patch.gameDate) ?? patch.gameDate };
        if (patch.knownSince?.label) patch = { ...patch, knownSince: this._toCalendarDate(patch.knownSince) ?? patch.knownSince };
        const next = this._normalizeHistoryEntry({
            ...current,
            ...patch,
            id: current.id,
            updatedAt: new Date().toISOString(),
            refs: Array.isArray(patch.refs) ? patch.refs : current.refs,
            // The author only changes when the GM sets it (writing on behalf of a player).
            authorUserId: patch.authorUserId !== undefined ? patch.authorUserId : current.authorUserId,
            authorName: patch.authorName !== undefined ? patch.authorName : current.authorName,
            createdAt: current.createdAt,
            // Merged, not replaced: more than one add-on may keep a key in here, and a save
            // that does not touch payload at all must not wipe out what another one wrote.
            payload: (patch.payload && typeof patch.payload === "object")
                ? { ...current.payload, ...patch.payload }
                : current.payload
        });
        store.entries[index] = next;
        const saved = await this._saveHistoryStore(store);
        if (saved && next.concealed !== current.concealed) await this._syncRecapPageAccess(next);
        return saved;
    }

    /**
     * A chronicle entry a player writes, carried out by the GM: sent from the player's own
     * FANG over the socket, or handed in by an add-on that acts for the player
     * (`api.view.asUser(id).history.add`). Both take the same way, so an add-on gets no more
     * than the player would: the author is `sender` (for the socket, the user the server names),
     * the entry is released to players without GM text, and an add-on may check or trim it
     * first (hook `fang.playerHistoryEntry`, e.g. FANG Premium for journeys and quests).
     * A missing game date means today, worked out after that hook, so an add-on may date it.
     *
     * @returns {Promise<{id:string}|{reason:string}>}
     */
    async _createPlayerHistoryEntry(sender, payload = {}, { notifyAuthor = true, recapContent = null } = {}) {
        if (!game.user?.isGM) return { reason: "not-gm" };
        if (!game.settings.get("fang", "playerChronicle")) return { reason: "not-allowed" };
        if (!sender || sender.isGM) return { reason: "not-player" };
        payload.authorUserId = sender.id;
        payload.authorName = sender.name;
        if (Hooks.call("fang.playerHistoryEntry", payload, sender) === false) return { reason: "refused" };
        if (!String(payload.title || payload.playerText || "").trim()) return { reason: "empty" };
        const id = await this._createHistoryEntry({
            node: payload.nodeId ? { id: payload.nodeId } : null,
            refs: Array.isArray(payload.refs) ? payload.refs : null,
            title: payload.title,
            playerText: payload.playerText,
            gmText: "",
            gameDate: payload.gameDate ?? this.detectCurrentGameDate(),
            knownSince: payload.knownSince || null,
            kind: payload.kind,
            visibility: "players",
            origin: payload.origin,
            type: payload.type,
            editableByPlayers: payload.editableByPlayers,
            authorUserId: payload.authorUserId,
            authorName: payload.authorName,
            // The entry's own free-form bag, e.g. an add-on's location tag.
            payload: (payload.entryPayload && typeof payload.entryPayload === "object") ? payload.entryPayload : null,
            // A player may narrow who reads their entry, never widen it.
            onlyFor: Array.isArray(payload.onlyFor) ? payload.onlyFor.filter(a => typeof a === "string") : null,
            concealed: payload.concealed === true,
            notifyAuthor,
            recapContent
        });
        return typeof id === "string" ? { id } : { reason: "failed" };
    }

    /**
     * A player's change to a chronicle entry, carried out by the GM. `senderId` is the user
     * the server says sent the socket message, never what the message claims: API.md promised
     * that a player changes their own entries only, but until 23.11.2026 any player could
     * rewrite any player entry by sending its id.
     */
    async _updateHistoryEntryFromPlayer(entryId, patch = {}, senderId = null) {
        if (!game.user?.isGM || !entryId) return false;
        const entry = this._getHistoryStore().entries.find(item => item.id === entryId);
        if (!fangView.playerMayEditEntry(entry, senderId)) return false;
        // Only what is sent changes: revealing an entry sends nothing but `concealed`.
        const cleanPatch = {};
        if (patch.title !== undefined) cleanPatch.title = String(patch.title || "").trim();
        if (patch.playerText !== undefined) cleanPatch.playerText = String(patch.playerText || "").trim();
        if (typeof patch.concealed === "boolean") cleanPatch.concealed = patch.concealed;
        if (!Object.keys(cleanPatch).length) return false;
        if (!String(cleanPatch.title ?? entry.title ?? "").trim() && !String(cleanPatch.playerText ?? entry.playerText ?? "").trim()) return false;
        return this._updateHistoryEntry(entryId, cleanPatch);
    }

    async _recordAutoHistoryEntry({ type, nodes = [], title, playerText, gmText = "", kind = "insight" } = {}) {
        const entryNodes = nodes.filter(Boolean);
        if (!entryNodes.length || !playerText) return false;
        return this._createHistoryEntry({
            refs: entryNodes.map(node => ({ type: "node", id: node.id })),
            title,
            playerText,
            gmText,
            gameDate: this.detectCurrentGameDate(),
            kind,
            visibility: "players",
            origin: "auto",
            type,
            editableByPlayers: true
        });
    }

    async _recordNodeAppearedHistory(node) {
        const name = this._getHistoryPlayerNodeName(node);
        return this._recordAutoHistoryEntry({
            type: "node-added",
            nodes: [node],
            title: this._localize("FANG.History.Auto.NodeAppearedTitle", "Appeared"),
            playerText: this._localize("FANG.History.Auto.NodeAppearedText", "{name} tritt in Erscheinung.").replace("{name}", name),
            gmText: node?.hidden ? `${node.name || name} wurde verdeckt als ${name} in den Graphen aufgenommen.` : "",
            kind: "encounter"
        });
    }

    async _recordIdentityRevealedHistory(node, previousAlias = "") {
        return this._recordAutoHistoryEntry({
            type: "identity-revealed",
            nodes: [node],
            title: this._localize("FANG.History.Auto.IdentityRevealedTitle", "Identität enthüllt"),
            playerText: this._localize("FANG.History.Auto.IdentityRevealedText", "Die wahre Identität wird enthüllt: {name}.").replace("{name}", node?.name || this._localize("FANG.Dropdowns.Unknown", "Unknown")),
            gmText: previousAlias ? `${previousAlias} wurde als ${node?.name || ""} enthüllt.` : "",
            kind: "insight"
        });
    }

    async _recordRelationshipHistory(sourceNode, targetNode, label = "") {
        // A connection with a GM-only character is GM-only itself; an entry players read would
        // still tell them it exists ("Unknown and X are connected").
        if (sourceNode?.gmOnly === true || targetNode?.gmOnly === true) return false;
        const sourceName = this._getHistoryPlayerNodeName(sourceNode);
        const targetName = this._getHistoryPlayerNodeName(targetNode);
        const hasLabel = String(label || "").trim();
        const key = hasLabel ? "FANG.History.Auto.RelationshipTextWithLabel" : "FANG.History.Auto.RelationshipText";
        const fallback = hasLabel ? "{source} und {target} stehen in Beziehung: {label}." : "Zwischen {source} und {target} wird eine Verbindung sichtbar.";
        const playerText = this._localize(key, fallback)
            .replace("{source}", sourceName)
            .replace("{target}", targetName)
            .replace("{label}", hasLabel);
        return this._recordAutoHistoryEntry({
            type: "relationship-added",
            nodes: [sourceNode, targetNode],
            title: this._localize("FANG.History.Auto.RelationshipTitle", "Neue Verbindung"),
            playerText,
            kind: "relationship"
        });
    }

    _canQuestHistoryBeVisibleToPlayers(node, quest) {
        if (!node || !quest || quest.visibleToPlayers === false) return false;
        if (node.hidden && node.showHiddenQuestsToPlayers === false) return false;
        return true;
    }

    async _recordQuestVisibleHistory(node, quest) {
        if (!this._canQuestHistoryBeVisibleToPlayers(node, quest)) return false;
        const nodeName = this._getHistoryPlayerNodeName(node);
        const questName = quest?.name || this._localize("FANG.ContextMenu.OpenQuest", "Auftrag");
        return this._recordAutoHistoryEntry({
            type: "quest-visible",
            nodes: [node],
            title: this._localize("FANG.History.Auto.QuestVisibleTitle", "Auftrag"),
            playerText: this._localize("FANG.History.Auto.QuestVisibleText", "{name} hat einen Auftrag: {quest}.")
                .replace("{name}", nodeName)
                .replace("{quest}", questName),
            kind: "quest"
        });
    }

    _canFactionHistoryBeVisibleToPlayers(node, faction) {
        if (!node || !faction) return false;
        if (node.hidden) return false;
        return faction.playerVisible !== false;
    }

    async _recordFactionAssignedHistory(node, faction) {
        if (!this._canFactionHistoryBeVisibleToPlayers(node, faction)) return false;
        const nodeName = this._getHistoryPlayerNodeName(node);
        const factionName = faction?.name || this._localize("FANG.History.Faction", "Fraktion");
        return this._recordAutoHistoryEntry({
            type: "faction-assigned",
            nodes: [node],
            title: this._localize("FANG.History.Auto.FactionAssignedTitle", "Fraktion"),
            playerText: this._localize("FANG.History.Auto.FactionAssignedText", "{name} wird mit {faction} in Verbindung gebracht.")
                .replace("{name}", nodeName)
                .replace("{faction}", factionName),
            kind: "faction"
        });
    }

    _getHistoryPanelHost() {
        return this.element?.querySelector(".fang-app-container") || this.element;
    }

    /**
     * Wire the time axis: a tick per game day, oldest left. Clicking one scrolls the log to that
     * day; scrolling the log moves the marker. When there are more days than fit, the axis is
     * dragged or wheeled sideways -- deliberately without a scrollbar, so it still reads as an
     * axis rather than a list that spilled over.
     */
    _wireHistoryTimeline(panel) {
        const log = panel.querySelector(".fang-history-log");
        const track = panel.querySelector(".fang-history-axis-scroll");
        const ticks = [...panel.querySelectorAll(".fang-history-tick")];
        const sections = [...panel.querySelectorAll(".fang-history-day")];
        const labelDate = panel.querySelector(".fang-history-axis-date");
        const labelCount = panel.querySelector(".fang-history-axis-count");
        if (!log || !track || !ticks.length || !sections.length) return;

        let activeIndex = 0;

        const showLabel = (tick) => {
            if (!labelDate) return;
            labelDate.textContent = tick?.dataset?.date ?? "";
            if (labelCount) labelCount.textContent = tick?.dataset?.count ?? "";
        };

        const keepTickInView = (tick) => {
            if (!tick) return;
            const left = tick.offsetLeft - track.scrollLeft;
            const right = left + tick.offsetWidth;
            if (left < 12) track.scrollLeft = tick.offsetLeft - 12;
            else if (right > track.clientWidth - 12) track.scrollLeft = tick.offsetLeft + tick.offsetWidth - track.clientWidth + 12;
        };

        const markActive = (dayIndex, { follow = true } = {}) => {
            activeIndex = dayIndex;
            let activeTick = null;
            for (const tick of ticks) {
                const isActive = Number(tick.dataset.dayIndex) === dayIndex;
                tick.classList.toggle("active", isActive);
                if (isActive) activeTick = tick;
            }
            showLabel(activeTick);
            if (follow) keepTickInView(activeTick);
        };

        // Hovering previews a day without losing where you are.
        for (const tick of ticks) {
            tick.addEventListener("pointerenter", () => showLabel(tick));
            tick.addEventListener("click", () => {
                if (track.dataset.dragged === "1") return;   // that was a drag, not a click
                const dayIndex = Number(tick.dataset.dayIndex);
                const section = sections.find(item => Number(item.dataset.dayIndex) === dayIndex);
                if (!section) return;
                const target = Math.max(0, section.offsetTop - log.offsetTop - 8);
                // Chrome quietly refuses a smooth scroll over a very large distance -- measured at
                // ~29000px it simply never starts, and the click looks broken. Nobody can follow an
                // animation that long anyway, so past a point just be there.
                const far = Math.abs(target - log.scrollTop) > 2000;
                log.scrollTo({ top: target, behavior: far ? "auto" : "smooth" });
                markActive(dayIndex);
            });
        }
        track.addEventListener("pointerleave", () => {
            const activeTick = ticks.find(tick => Number(tick.dataset.dayIndex) === activeIndex);
            showLabel(activeTick);
        });

        // Wheel over the axis moves it sideways; the log keeps its own wheel.
        track.addEventListener("wheel", (event) => {
            const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
            if (!delta || track.scrollWidth <= track.clientWidth) return;
            track.scrollLeft += delta;
            event.preventDefault();
        }, { passive: false });

        // Drag to pan. The threshold is what tells a drag from a click on a tick.
        let dragFrom = null;
        track.addEventListener("pointerdown", (event) => {
            if (track.scrollWidth <= track.clientWidth) return;
            dragFrom = { x: event.clientX, scrollLeft: track.scrollLeft, moved: false };
            track.dataset.dragged = "0";
            track.setPointerCapture?.(event.pointerId);
        });
        track.addEventListener("pointermove", (event) => {
            if (!dragFrom) return;
            const dx = event.clientX - dragFrom.x;
            if (!dragFrom.moved && Math.abs(dx) < 4) return;
            dragFrom.moved = true;
            track.classList.add("dragging");
            track.scrollLeft = dragFrom.scrollLeft - dx;
        });
        const endDrag = (event) => {
            if (!dragFrom) return;
            track.dataset.dragged = dragFrom.moved ? "1" : "0";
            track.classList.remove("dragging");
            track.releasePointerCapture?.(event.pointerId);
            dragFrom = null;
            // Let the click that follows a real drag be swallowed, then allow clicks again.
            if (track.dataset.dragged === "1") setTimeout(() => { track.dataset.dragged = "0"; }, 0);
        };
        track.addEventListener("pointerup", endDrag);
        track.addEventListener("pointercancel", endDrag);

        let scheduled = false;
        const syncActive = () => {
            scheduled = false;
            // At the bottom the last day may still begin below the cutoff -- there is no content
            // left to scroll it up. Mark it anyway, or the final day could never become active.
            if (log.scrollTop + log.clientHeight >= log.scrollHeight - 2) {
                markActive(Number(sections[sections.length - 1]?.dataset?.dayIndex ?? 0));
                return;
            }
            const cutoff = log.scrollTop + 24;
            let current = sections[0];
            for (const section of sections) {
                if (section.offsetTop - log.offsetTop <= cutoff) current = section;
                else break;
            }
            markActive(Number(current?.dataset?.dayIndex ?? 0));
        };
        log.addEventListener("scroll", () => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(syncActive);
        });

        // Start at the right-hand end: that is the present, and the top of the log.
        track.scrollLeft = track.scrollWidth;
        markActive(0, { follow: false });
    }

    _closeHistoryPanel() {
        this._getHistoryPanelHost()?.querySelector(".fang-history-canvas-panel")?.remove();
        this._historyPanelContext = null;
    }

    /**
     * The chronicle store changed. Redraw an open log in place, keeping the reading position --
     * but never while someone is filling in the entry form, which would throw away their text.
     */
    _onHistoryStoreChanged() {
        const context = this._historyPanelContext;
        if (context?.mode !== "log") return;
        const panel = this._getHistoryPanelHost()?.querySelector(".fang-history-canvas-panel");
        if (!panel) { this._historyPanelContext = null; return; }
        const node = context.nodeId ? this.graphData.nodes.find(n => n.id === context.nodeId) : null;
        if (context.nodeId && !node) { this._closeHistoryPanel(); return; }
        const scrollTop = panel.querySelector(".fang-history-log")?.scrollTop ?? 0;
        this._openHistoryDialog({ node });
        const log = this._getHistoryPanelHost()?.querySelector(".fang-history-log");
        if (log && scrollTop) log.scrollTop = scrollTop;
    }

    _closeCanvasPrompt() {
        this._getHistoryPanelHost()?.querySelector(".fang-canvas-prompt-panel")?.remove();
    }

    _openCanvasPrompt({ title, icon = "fa-circle-question", body = "", content = "", actions = [] } = {}) {
        return new Promise(resolve => {
            const panelHost = this._getHistoryPanelHost();
            this._closeCanvasPrompt();
            const panel = document.createElement("div");
            panel.className = "fang-canvas-prompt-panel";
            const actionButtons = actions.map(action => `
                <button type="button" class="fang-canvas-prompt-action ${this._escapeHtml(action.className || "")}" data-action="${this._escapeHtml(action.id)}">
                    <i class="fas ${this._escapeHtml(action.icon || "fa-check")}"></i>
                    <span>${this._escapeHtml(action.label || "")}</span>
                </button>`).join("");
            panel.innerHTML = `
                <div class="fang-canvas-prompt-card">
                    <header class="fang-canvas-prompt-header">
                        <h3><i class="fas ${this._escapeHtml(icon)}"></i> ${this._escapeHtml(title || "")}</h3>
                        <button type="button" class="fang-canvas-prompt-close" title="${this._escapeHtml(this._localize("FANG.UI.ClosePanel", "Close"))}"><i class="fas fa-times"></i></button>
                    </header>
                    <div class="fang-canvas-prompt-body">
                        ${body ? `<p>${this._escapeHtml(body)}</p>` : ""}
                        ${content}
                    </div>
                    <div class="fang-canvas-prompt-actions">
                        ${actionButtons}
                    </div>
                </div>`;
            panelHost?.appendChild(panel);

            const close = (value) => {
                panel.remove();
                resolve(value);
            };
            panel.querySelector(".fang-canvas-prompt-close")?.addEventListener("click", () => close(null));
            panel.querySelectorAll(".fang-canvas-prompt-action").forEach(button => {
                button.addEventListener("click", () => {
                    const action = actions.find(item => item.id === button.dataset.action);
                    close(typeof action?.resolve === "function" ? action.resolve(panel) : action?.id);
                });
            });
        });
    }

    async _promptActorDropVisibility(actor) {
        if (!game.user?.isGM) {
            return { hidden: false, displayName: "" };
        }
        const unknown = this._localize("FANG.Dropdowns.Unknown", "Unbekannt");
        return this._openCanvasPrompt({
            title: this._localize("FANG.Dialogs.ActorDropVisibilityTitle", "Token anzeigen"),
            icon: "fa-user-plus",
            body: this._localize("FANG.Dialogs.ActorDropVisibilityBody", "Wie soll der neue Token fuer Spieler erscheinen?").replace("{name}", actor?.name || ""),
            content: `
                <div class="fang-canvas-prompt-fields">
                    <label>${this._escapeHtml(this._localize("FANG.Dialogs.IdentityAlias", "Alias"))}</label>
                    <input type="text" class="fang-drop-alias" value="${this._escapeHtml(unknown)}">
                    <p class="hint">${this._escapeHtml(this._localize("FANG.Dialogs.ActorDropAliasHint", "Der Alias wird nur verwendet, wenn du den Token verdeckt hinzufuegst."))}</p>
                </div>`,
            actions: [
                {
                    id: "visible",
                    label: this._localize("FANG.Dialogs.ActorDropVisible", "Offen anzeigen"),
                    icon: "fa-eye",
                    className: "primary",
                    resolve: () => ({ hidden: false, displayName: "" })
                },
                {
                    id: "hidden",
                    label: this._localize("FANG.Dialogs.ActorDropHidden", "Verdeckt anzeigen"),
                    icon: "fa-user-secret",
                    resolve: (panel) => ({
                        hidden: true,
                        displayName: panel.querySelector(".fang-drop-alias")?.value?.trim() || unknown
                    })
                },
                {
                    id: "gmOnly",
                    label: this._localize("FANG.Dialogs.ActorDropGMOnly", "Nur GM"),
                    icon: "fa-user-shield",
                    className: "danger",
                    resolve: () => ({ hidden: true, gmOnly: true, displayName: unknown })
                }
            ]
        });
    }

    _openAddHistoryEntryDialog({ node = null, refresh = null, entry = null } = {}) {
        if (entry ? !this._canEditHistoryEntry(entry) : !this._canCreateHistoryEntry()) return;
        const isGM = game.user?.isGM;
        const editingEntry = entry ? this._normalizeHistoryEntry(entry) : null;
        const safeNodeName = node ? this._getSafeNodeName(node, game.user) : "";
        const detectedGameDate = this.detectCurrentGameDate();
        const categorySource = editingEntry?.origin === "auto"
            ? this._getHistoryCategories()
            : (() => {
                const list = this._getManualHistoryCategories();
                // A GM editing a player's recap must keep seeing "flashback" in the list, or
                // saving would quietly refile it as something else.
                if (editingEntry && !list.some(category => category.kind === editingEntry.kind)) {
                    const own = this._getHistoryCategory(editingEntry.kind);
                    if (own) return [own, ...list];
                }
                return list;
            })();
        const categoryOptions = categorySource
            .map(category => `<option value="${this._escapeHtml(category.kind)}" ${category.kind === (editingEntry?.kind || "insight") ? "selected" : ""}>${this._escapeHtml(category.label)}</option>`)
            .join("");
        const canEditCategory = !editingEntry || editingEntry.origin !== "auto";
        const title = node
            ? (editingEntry ? this._localize("FANG.History.EditEventForNode", "Edit Event for {name}") : this._localize("FANG.History.AddEventForNode", "Add Event for {name}")).replace("{name}", safeNodeName)
            : (editingEntry ? this._localize("FANG.History.EditEvent", "Edit Event") : this._localize("FANG.History.AddEvent", "Add Event"));
        // The GM can write an entry on behalf of a player: what someone said at the table,
        // their notes, their recap. It then stands under their name, as if they had written it.
        const monitorName = String(game.settings.get("fang", "monitorDisplayName") || "").trim().toLowerCase();
        const authorPlayers = isGM
            ? game.users.filter(u => !u.isGM && !(monitorName && u.name.toLowerCase().includes(monitorName))).sort((a, b) => this._personLabel(a).localeCompare(this._personLabel(b)))
            : [];
        const currentAuthorIsPlayer = !!editingEntry?.authorUserId && authorPlayers.some(u => u.id === editingEntry.authorUserId);
        const authorField = isGM && authorPlayers.length ? `
                    <label for="fang-history-author">${this._escapeHtml(this._localize("FANG.History.EnteredByLabel", "Entered by"))}</label>
                    <select id="fang-history-author">
                        <option value="">${this._escapeHtml(this._localize("FANG.History.EnteredBySelf", "Me ({name})").replace("{name}", game.user.name))}</option>
                        ${authorPlayers.map(u => `<option value="${this._escapeHtml(u.id)}" ${currentAuthorIsPlayer && editingEntry.authorUserId === u.id ? "selected" : ""}>${this._escapeHtml(this._personLabel(u))}</option>`).join("")}
                    </select>
                    <p class="fang-hint">${this._escapeHtml(this._localize("FANG.History.EnteredByHint", "Enter it on behalf of a player: it then stands under their name, is released to the players and they can edit it."))}</p>` : "";
        const gmFields = isGM ? `
                    ${authorField}
                    <label>${this._escapeHtml(this._localize("FANG.History.GMText", "GM Notes"))}</label>
                    <textarea id="fang-history-gm-text" placeholder="${this._escapeHtml(this._localize("FANG.History.GMTextHint", "Private GM context."))}">${this._escapeHtml(editingEntry?.gmText || "")}</textarea>
                    <p class="fang-hint">${this._escapeHtml(this._localize("FANG.History.GMTextPrivate", "GM notes stay private - players never see them, released or not."))}</p>
                    <div class="fang-history-release">
                        <label class="fang-editor-check"><input type="checkbox" id="fang-history-visible" ${editingEntry?.visibility === "players" ? "checked" : ""}> ${this._escapeHtml(this._localize("FANG.History.ReleaseEntry", "Release the whole entry to players"))}</label>
                        <p class="fang-hint">${this._escapeHtml(this._localize("FANG.History.ReleaseEntryHint", "Unticked, the entry stays visible to the GM alone."))}</p>
                    </div>` : "";
        const formGameDate = editingEntry?.gameDate || detectedGameDate;
        // Two questions, kept apart: WHEN did it happen, and did we only find out about it now.
        // Backfilling last session's notes is not the same thing as a revelation about the past,
        // and lumping them together was what made the free-text field so easy to get wrong.
        const isEarlier = !!editingEntry && formGameDate.label !== detectedGameDate.label;
        const knownDays = this._getKnownGameDays().filter(day => day.label !== detectedGameDate.label);
        const matchedDayIndex = knownDays.findIndex(day => day.label === formGameDate.label);
        // Picking a fresh date is the common case for a back-dated entry, so it goes first;
        // burying it under every day the chronicle already knows is what made it hard to find.
        const useCustom = matchedDayIndex === -1;
        const knownOptions = knownDays
            .map((day, index) => `<option value="${index}" data-label="${this._escapeHtml(day.label)}" data-sort="${this._escapeHtml(day.sort)}" ${index === matchedDayIndex ? "selected" : ""}>${this._escapeHtml(day.label)}</option>`)
            .join("");
        const dayOptions = `<option value="custom" ${useCustom ? "selected" : ""}>${this._escapeHtml(this._localize("FANG.History.CustomDate", "Own date..."))}</option>`
            + (knownOptions ? `<optgroup label="${this._escapeHtml(this._localize("FANG.History.KnownDays", "Days in the chronicle"))}">${knownOptions}</optgroup>` : "");
        // A real date picker whenever the world has a calendar: month names with their true
        // lengths (Harptos festivals are one-day months), the year as a spinner. Falls back to a
        // text field when there is no calendar to ask.
        const picker = this._getCalendarPickerModel();
        // With no calendar at all the world runs on real dates, so back-dating gets a real date
        // field rather than a text box someone has to spell consistently.
        const useRealDate = !picker && detectedGameDate.source === "real-time";
        const realDateValue = useRealDate ? this._toDateInputValue(editingEntry ? null : new Date()) : "";
        const customControl = picker
            ? `<div class="fang-history-picker" ${useCustom ? "" : "hidden"}>
                            <select id="fang-history-pick-day"></select>
                            <select id="fang-history-pick-month">${picker.months.map(month => `<option value="${month.index}" ${month.index === picker.monthIndex ? "selected" : ""}>${this._escapeHtml(month.name)}</option>`).join("")}</select>
                            <input type="number" id="fang-history-pick-year" value="${picker.displayYear}" data-year-offset="${picker.yearOffset}" step="1">
                        </div>
                        <p class="fang-history-picked" ${useCustom ? "" : "hidden"}><i class="fas fa-calendar-day" aria-hidden="true"></i><span></span></p>`
            : useRealDate
                ? `<input type="date" id="fang-history-pick-date" value="${this._escapeHtml(realDateValue)}" ${useCustom ? "" : "hidden"}>
                        <p class="fang-history-picked" ${useCustom ? "" : "hidden"}><i class="fas fa-calendar-day" aria-hidden="true"></i><span></span></p>`
                : `<input type="text" id="fang-history-date" value="${this._escapeHtml(useCustom ? formGameDate.label : "")}" placeholder="${this._escapeHtml(this._localize("FANG.History.GameDatePlaceholder", "e.g. 12th of Praios"))}" ${useCustom ? "" : "hidden"}>`;
        const recapAuthors = this._getRecapAuthors();
        const recapAuthorOptions = recapAuthors
            .map(a => `<option value="${this._escapeHtml(a.actorId ?? "")}">${this._escapeHtml(a.name)}</option>`)
            .join("");
        const dateReadonly = !isGM && editingEntry;
        const dateControl = dateReadonly
            ? `<label>${this._escapeHtml(this._localize("FANG.History.GameDate", "Game Date"))}</label>
                    <input type="text" id="fang-history-date" value="${this._escapeHtml(formGameDate.label)}" readonly>`
            : `<label>${this._escapeHtml(this._localize("FANG.History.When", "When did it happen?"))}</label>
                    <div class="fang-segmented fang-history-when">
                        <button type="button" class="fang-segment${isEarlier ? "" : " active"}" data-when="today"><span class="fang-history-when-main"><i class="fas fa-calendar-day" aria-hidden="true"></i>${this._escapeHtml(this._localize("FANG.History.WhenToday", "Today"))}</span><span class="fang-history-when-date">${this._escapeHtml(detectedGameDate.label)}${detectedGameDate.time ? " · " + this._escapeHtml(detectedGameDate.time) : ""}</span></button>
                        <button type="button" class="fang-segment${isEarlier ? " active" : ""}" data-when="earlier"><span class="fang-history-when-main"><i class="fas fa-clock-rotate-left" aria-hidden="true"></i>${this._escapeHtml(this._localize("FANG.History.WhenEarlier", "On an earlier day"))}</span></button>
                    </div>
                    <div class="fang-history-when-earlier" ${isEarlier ? "" : "hidden"}>
                        <label>${this._escapeHtml(this._localize("FANG.History.PickDay", "Game day"))}</label>
                        <select id="fang-history-day">${dayOptions}</select>
                        ${customControl}
                        <label class="fang-editor-check"><input type="checkbox" id="fang-history-learned-today" ${editingEntry?.knownSince?.label ? "checked" : ""}> ${this._escapeHtml(this._localize("FANG.History.LearnedToday", "We only found out about this today"))}</label>
                        <p class="fang-hint">${this._escapeHtml(this._localize("FANG.History.LearnedTodayHint", "The entry stays on the day it happened and is marked as a flashback."))}</p>
                    </div>`;
        const panelHost = this._getHistoryPanelHost();
        this._closeHistoryPanel();
        this._historyPanelContext = { mode: "editor", nodeId: node?.id || null };
        const panel = document.createElement("div");
        panel.className = "fang-history-canvas-panel";
        panel.innerHTML = `
            <div class="fang-history-canvas-card">
                <header class="fang-history-canvas-header">
                    <h3><i class="fas fa-feather"></i> ${this._escapeHtml(title)}</h3>
                    <button type="button" class="fang-history-canvas-close" title="${this._escapeHtml(this._localize("FANG.UI.ClosePanel", "Close panel"))}"><i class="fas fa-times"></i></button>
                </header>
                <!-- Two columns where there is room: what, when and who on the left, the texts
                     on the right. One long column meant scrolling past everything to save. -->
                <div class="fang-history-editor">
                    <div class="fang-history-col fang-history-col-facts">
                        ${node ? `<p class="hint">${this._escapeHtml(this._localize("FANG.History.LinkedTo", "Linked to"))}: <strong>${this._escapeHtml(safeNodeName)}</strong></p>` : ""}
                        ${dateControl}
                        <label>${this._escapeHtml(this._localize("FANG.History.Category", "Category"))}</label>
                        <select id="fang-history-kind" ${canEditCategory ? "" : "disabled"}>${categoryOptions}</select>
                        <label id="fang-history-title-label">${this._escapeHtml(this._localize("FANG.History.Title", "Title"))}</label>
                        <input type="text" id="fang-history-title" value="${this._escapeHtml(editingEntry?.title || "")}">
                        <select id="fang-history-recap-author" hidden>${recapAuthorOptions}</select>
                        ${!editingEntry || isGM || editingEntry.authorUserId === game.user.id ? `<label class="fang-editor-check"><input type="checkbox" id="fang-history-concealed" ${editingEntry?.concealed ? "checked" : ""}> ${this._escapeHtml(this._localize("FANG.History.ConcealLabel", "Keep it concealed for now"))}</label>
                        <p class="fang-hint">${this._escapeHtml(this._localize("FANG.History.ConcealHint", "Already in the chronicle, but only its author and the GM see it until it is revealed."))}</p>` : ""}
                        <div id="fang-history-location-extension"></div>
                    </div>
                    <div class="fang-history-col fang-history-col-texts">
                        <label id="fang-history-player-text-label">${this._escapeHtml(this._localize("FANG.History.PlayerText", "Player Text"))}</label>
                        <p class="fang-hint fang-history-recap-note" hidden>${this._escapeHtml(this._localize("FANG.History.RecapNote", "Only a short line for the log here - the recap itself opens as a journal page once you save."))}</p>
                        <textarea id="fang-history-player-text" placeholder="${this._escapeHtml(this._localize("FANG.History.PlayerTextHint", "Safe text players may see if published."))}">${this._escapeHtml(editingEntry?.playerText || "")}</textarea>
                        ${gmFields}
                        ${editingEntry ? `<button type="button" class="btn secondary-btn fang-history-recap-open"><i class="fas fa-book-open"></i> ${this._escapeHtml(editingEntry.recapPageId ? this._localize("FANG.History.RecapOpen", "Open recap") : this._localize("FANG.History.RecapCreate", "Write recap"))}</button>` : ""}
                    </div>
                </div>
                <div class="fang-history-editor-actions">
                    <button type="button" class="btn action-btn fang-history-save"><i class="fas fa-save"></i> ${this._escapeHtml(this._localize("FANG.Dialogs.BtnSave", "Save"))}</button>
                    <button type="button" class="btn secondary-btn fang-history-cancel"><i class="fas fa-arrow-left"></i> ${this._escapeHtml(this._localize("FANG.Dialogs.BtnCancel", "Cancel"))}</button>
                </div>
            </div>`;
        panelHost?.appendChild(panel);

        // An add-on that wants to tag the entry (with a location, say) puts its own fields
        // into #fang-history-location-extension.
        Hooks.callAll("fang.historyEntryFormRender", this, panel, { node, editingEntry });

        // The player text means something different for a recap: there it is the teaser in the
        // log, not the text itself. Say so, instead of leaving an empty box that looks like the
        // place to write five paragraphs.
        const kindSelect = panel.querySelector("#fang-history-kind");
        const recapNote = panel.querySelector(".fang-history-recap-note");
        const playerLabel = panel.querySelector("#fang-history-player-text-label");
        const playerBox = panel.querySelector("#fang-history-player-text");
        const titleLabel = panel.querySelector("#fang-history-title-label");
        const titleBox = panel.querySelector("#fang-history-title");
        const authorSelect = panel.querySelector("#fang-history-recap-author");
        const onBehalf = panel.querySelector("#fang-history-author");
        const releaseBox = panel.querySelector("#fang-history-visible");
        const syncOnBehalf = () => {
            if (!onBehalf || !releaseBox) return;
            const forPlayer = !!onBehalf.value;
            if (forPlayer) releaseBox.checked = true;
            releaseBox.disabled = forPlayer;
        };
        onBehalf?.addEventListener("change", syncOnBehalf);
        syncOnBehalf();
        const zeigeKategorie = () => {
            const istRueckblick = kindSelect?.value === "flashback";
            // A recap needs no summary and no headline typed by hand: it is someone's recap of a
            // session, so the entry says whose, and everything else is on the page.
            if (recapNote) recapNote.hidden = !istRueckblick;
            if (playerLabel) playerLabel.hidden = istRueckblick;
            if (playerBox) playerBox.hidden = istRueckblick;
            if (titleBox) titleBox.hidden = istRueckblick;
            if (authorSelect) authorSelect.hidden = !istRueckblick;
            if (titleLabel) {
                titleLabel.textContent = istRueckblick
                    ? this._localize("FANG.History.RecapWhose", "Whose recap?")
                    : this._localize("FANG.History.Title", "Title");
            }
        };
        kindSelect?.addEventListener("change", zeigeKategorie);
        authorSelect?.addEventListener("change", () => { authorSelect.dataset.touched = "1"; });
        zeigeKategorie();

        const whenButtons = [...panel.querySelectorAll(".fang-history-when button")];
        const earlierBlock = panel.querySelector(".fang-history-when-earlier");
        const daySelect = panel.querySelector("#fang-history-day");
        const customDate = panel.querySelector("#fang-history-date");
        for (const button of whenButtons) {
            button.addEventListener("click", () => {
                for (const other of whenButtons) other.classList.toggle("active", other === button);
                if (earlierBlock) earlierBlock.hidden = button.dataset.when !== "earlier";
            });
        }
        const realDateInput = panel.querySelector("#fang-history-pick-date");
        const pickerBox = panel.querySelector(".fang-history-picker");
        const pickedHint = panel.querySelector(".fang-history-picked");
        const pickDay = panel.querySelector("#fang-history-pick-day");
        const pickMonth = panel.querySelector("#fang-history-pick-month");
        const pickYear = panel.querySelector("#fang-history-pick-year");

        const refillDays = (keep = null) => {
            if (!picker || !pickDay || !pickMonth) return;
            const month = picker.months[Number(pickMonth.value)] ?? picker.months[0];
            const wanted = keep ?? (Number(pickDay.value) || 1);
            pickDay.innerHTML = Array.from({ length: month.days }, (_, i) =>
                `<option value="${i}" ${i === Math.min(wanted, month.days) - 1 ? "selected" : ""}>${i + 1}</option>`).join("");
        };
        const kernJahr = () => Number(pickYear.value) - Number(pickYear.dataset.yearOffset || 0);
        const showPicked = () => {
            if (!picker || !pickedHint) return;
            const described = this._describePickedGameDate(kernJahr(), Number(pickMonth.value), Number(pickDay.value));
            const ziel = pickedHint.querySelector("span") ?? pickedHint;
            ziel.textContent = described?.label || "";
        };
        const showPickedReal = () => {
            if (!realDateInput || !pickedHint) return;
            const [year, month, day] = String(realDateInput.value || "").split("-").map(Number);
            const described = Number.isFinite(year) ? this._describeRealWorldDate(new Date(year, month - 1, day)) : null;
            const ziel = pickedHint.querySelector("span") ?? pickedHint;
            ziel.textContent = described?.label || "";
        };
        if (realDateInput) {
            showPickedReal();
            realDateInput.addEventListener("change", showPickedReal);
            realDateInput.addEventListener("input", showPickedReal);
        }
        if (picker) {
            refillDays(picker.dayIndex + 1);
            showPicked();
            pickMonth?.addEventListener("change", () => { refillDays(); showPicked(); });
            pickDay?.addEventListener("change", showPicked);
            pickYear?.addEventListener("change", showPicked);
            pickYear?.addEventListener("input", showPicked);
        }

        daySelect?.addEventListener("change", () => {
            const custom = daySelect.value === "custom";
            if (customDate) customDate.hidden = !custom;
            if (realDateInput) realDateInput.hidden = !custom;
            if (pickerBox) pickerBox.hidden = !custom;
            if (pickedHint) pickedHint.hidden = !custom;
            if (custom) {
                if (picker) showPicked();
                else if (realDateInput) showPickedReal();
                else customDate?.focus();
            }
        });

        panel.querySelector(".fang-history-recap-open")?.addEventListener("click", async () => {
            if (editingEntry) await this._openRecapPage(editingEntry.id);
        });
        panel.querySelector(".fang-history-canvas-close")?.addEventListener("click", () => this._closeHistoryPanel());
        panel.querySelector(".fang-history-cancel")?.addEventListener("click", () => {
            if (typeof refresh === "function") refresh();
            else this._openHistoryDialog({ node });
        });
        panel.querySelector(".fang-history-save")?.addEventListener("click", async () => {
            const kindNow = canEditCategory ? (panel.querySelector("#fang-history-kind")?.value || "insight") : (editingEntry?.kind || "insight");
            const istRueckblick = kindNow === "flashback";
            const gewaehlt = istRueckblick
                ? recapAuthors.find(a => (a.actorId ?? "") === (panel.querySelector("#fang-history-recap-author")?.value ?? ""))
                : null;
            const authorBox = panel.querySelector("#fang-history-recap-author");
            // An existing recap keeps its heading unless someone picks a different character;
            // re-deriving it on every save would quietly rename entries written months ago.
            const behalteTitel = istRueckblick && editingEntry?.title && authorBox?.dataset?.touched !== "1";
            const entryTitle = !istRueckblick
                ? (panel.querySelector("#fang-history-title")?.value?.trim() || "")
                : behalteTitel
                    ? editingEntry.title
                    : this._localize("FANG.History.RecapBy", "Recap by {name}").replace("{name}", gewaehlt?.name || game.user.name);
            const playerText = istRueckblick ? "" : (panel.querySelector("#fang-history-player-text")?.value?.trim() || "");
            const gmText = isGM ? (panel.querySelector("#fang-history-gm-text")?.value?.trim() || "") : "";
            if (!entryTitle && !playerText && !gmText) return;
            // Tie the recap to the character's node when it is in the graph, so it also turns up
            // in that token's own chronicle rather than only in the global one.
            const recapNode = gewaehlt?.actorId ? this.graphData.nodes.find(n => n.actorId === gewaehlt.actorId) : null;
            const gameDate = this._readHistoryFormGameDate(panel, detectedGameDate, formGameDate, dateReadonly);
            const writtenFor = isGM ? game.users.get(panel.querySelector("#fang-history-author")?.value || "") : null;
            const patch = {
                title: entryTitle || this._localize("FANG.History.Untitled", "Untitled insight"),
                playerText,
                gmText,
                kind: kindNow,
                gameDate: gameDate.gameDate,
                knownSince: gameDate.knownSince,
                visibility: isGM && (writtenFor || panel.querySelector("#fang-history-visible")?.checked) ? "players" : (isGM ? "gm" : "players")
            };
            if (writtenFor) {
                patch.authorUserId = writtenFor.id;
                patch.authorName = writtenFor.name;
                patch.editableByPlayers = true;
            } else if (isGM && panel.querySelector("#fang-history-author") && (!editingEntry || currentAuthorIsPlayer)) {
                patch.authorUserId = game.user.id;
                patch.authorName = game.user.name;
            }
            // An add-on collects whatever it put into the slot above into this bag.
            const extraPayload = {};
            // `refs` is what the entry is attached to. An add-on may change the list in
            // place, so that everyone it names finds the entry in their own chronicle.
            const baseNode = recapNode ?? node;
            const refs = editingEntry ? (editingEntry.refs ?? []).map(ref => ({ ...ref })) : (baseNode?.id ? [{ type: "node", id: baseNode.id }] : []);
            const refsBefore = JSON.stringify(refs);
            Hooks.callAll("fang.historyEntrySaving", this, extraPayload, panel, { node, editingEntry, refs });
            // Ein Zusatz darf das Datum „heute“ eines neuen Eintrags ersetzen, etwa durch die Uhr
            // einer Teilgruppe (FANG Premium). Ein von Hand gewähltes Datum bleibt.
            const dateOverride = extraPayload.gameDateOverride;
            delete extraPayload.gameDateOverride;
            const pickedEarlier = panel.querySelector('.fang-history-when button[data-when="earlier"]')?.classList.contains("active");
            if (!editingEntry && !dateReadonly && !pickedEarlier && dateOverride?.label) patch.gameDate = { ...dateOverride };
            if (Object.keys(extraPayload).length) patch.payload = extraPayload;
            const concealBox = panel.querySelector("#fang-history-concealed");
            if (concealBox) patch.concealed = !!concealBox.checked;
            if (JSON.stringify(refs) !== refsBefore) patch.refs = refs;
            if (!isGM && editingEntry) {
                delete patch.kind;
                delete patch.gmText;
                delete patch.gameDate;
                delete patch.knownSince;
                delete patch.visibility;
                delete patch.payload;
                delete patch.refs;
            }
            let neueId = null;
            if (editingEntry) await this._updateHistoryEntry(editingEntry.id, patch);
            else neueId = await this._createHistoryEntry({ node: recapNode ?? node, ...patch, notifyAuthor: !writtenFor });
            if (typeof refresh === "function") refresh();
            else this._openHistoryDialog({ node });
            // Straight into the page for a fresh recap: the form asked for a heading and a
            // sentence for the log, the writing itself happens in the journal editor.
            if (typeof neueId === "string" && patch.kind === "flashback") await this._openRecapPage(neueId);
        });
    }

    /**
     * Read the game date out of the entry form. Picking an existing day carries that day's own
     * sort key over verbatim, which is the point: a hand-typed label sorts nowhere.
     */
    _readHistoryFormGameDate(panel, detectedGameDate, formGameDate, readonly = false) {
        if (readonly) return { gameDate: formGameDate, knownSince: null };
        const earlier = panel.querySelector('.fang-history-when button[data-when="earlier"]')?.classList.contains("active");
        if (!earlier) return { gameDate: { ...detectedGameDate }, knownSince: null };

        const daySelect = panel.querySelector("#fang-history-day");
        const option = daySelect?.selectedOptions?.[0];
        let gameDate;
        if (option && option.value !== "custom") {
            gameDate = { label: option.dataset.label || "", sort: option.dataset.sort || "", source: "chronicle" };
        } else {
            const realDate = panel.querySelector("#fang-history-pick-date");
            if (realDate) {
                const [year, month, day] = String(realDate.value || "").split("-").map(Number);
                if (Number.isFinite(year)) gameDate = this._describeRealWorldDate(new Date(year, month - 1, day));
                // A day chosen by hand carries no time -- same reasoning as the calendar picker.
                if (gameDate) gameDate = { ...gameDate, time: "" };
            }
            const pickMonth = panel.querySelector("#fang-history-pick-month");
            const pickDay = panel.querySelector("#fang-history-pick-day");
            const pickYear = panel.querySelector("#fang-history-pick-year");
            const picked = pickMonth && pickDay && pickYear
                ? this._describePickedGameDate(
                    Number(pickYear.value) - Number(pickYear.dataset.yearOffset || 0),
                    Number(pickMonth.value),
                    Number(pickDay.value))
                : null;
            if (picked?.label) gameDate = picked;
            else if (gameDate?.label) { /* already taken from the real-date field */ }
            else {
                const label = panel.querySelector("#fang-history-date")?.value?.trim() || "";
                gameDate = { label, sort: "", source: "manual" };
            }
        }
        if (!gameDate.label) gameDate = { ...detectedGameDate };
        const knownSince = panel.querySelector("#fang-history-learned-today")?.checked ? { ...detectedGameDate } : null;
        return { gameDate, knownSince };
    }

    _renderHistoryDialogContent({ node = null } = {}) {
        const entries = this._getHistoryEntriesForUser({ nodeId: node?.id || null });
        const grouped = new Map();
        for (const entry of entries) {
            const key = entry.gameDate.label || this._localize("FANG.History.UnknownDate", "Unscheduled");
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key).push(entry);
        }

        const canAdd = this._canCreateHistoryEntry(true);
        const canDelete = game.user?.isGM;
        // The monitor account is a display, not a seat at the table -- it gets no button at all.
        // Everyone else keeps theirs even when they cannot use it right now: a player's entry is
        // relayed through the GM, so without one online it stays disabled and says why. Hiding it
        // left them wondering whether the feature existed.
        const monitorName = String(game.settings.get("fang", "monitorDisplayName") || "").toLowerCase();
        const isMonitor = !!monitorName && String(game.user?.name || "").toLowerCase().includes(monitorName);
        const addBlockedHint = this._localize("FANG.Messages.WarnNoGMOnline", "No GM is online.");
        const addButton = isMonitor
            ? ""
            : `<button type="button" class="fang-history-add" ${canAdd ? "" : `disabled title="${this._escapeHtml(addBlockedHint)}"`}><i class="fas fa-plus"></i> ${this._escapeHtml(this._localize("FANG.History.AddEvent", "Add Event"))}</button>`;
        const empty = `<div class="fang-history-empty">${this._escapeHtml(this._localize("FANG.History.Empty", "No chronicle entries yet."))}</div>`;
        const dayGroups = [...grouped.entries()];
        const groupsHtml = dayGroups.map(([date, dayEntries], dayIndex) => `
            <section class="fang-history-day" data-day-index="${dayIndex}">
                <h3><i class="fas fa-calendar-day"></i> ${this._escapeHtml(date)}</h3>
                <ol class="fang-history-list">
                    ${dayEntries.map(entry => {
                        // A journey shows its destination in front, and every traveller alike below.
                        const place = this._historyEntryPlace(entry);
                        const primaryRef = node || place ? null : entry.displayRefs.find(ref => ref.type === "node");
                        const visibleRefs = node
                            ? entry.displayRefs.filter(ref => !(ref.type === "node" && ref.id === node.id))
                            : entry.displayRefs.filter(ref => !(primaryRef && ref.type === primaryRef.type && ref.id === primaryRef.id));
                        const refs = visibleRefs.length
                            ? `<div class="fang-history-refs">${visibleRefs.map(ref => `<span>${this._escapeHtml(ref.label)}</span>`).join("")}</div>`
                            : "";
                        const focusRef = entry.displayRefs.find(ref => ref.type === "node" && ref.canFocus);
                        const imageSrc = this._getHistoryEntryImage(entry);
                        const imageStyle = this._getHistoryEntryImageStyle(entry);
                        const canEdit = this._canEditHistoryEntry(entry);
                        const category = this._getHistoryCategory(entry.kind);
                        return `
                            <li class="fang-history-entry" data-entry-id="${this._escapeHtml(entry.id)}">
                                <div class="fang-history-entry-media">
                                    ${place
                                        ? `<span class="fang-history-place-media" data-tooltip="${this._escapeHtml(this._zoneName(place))}">${place.img && !(place.hidden && !game.user.isGM) ? this.zoneImageHtml(place) : `<i class="fas fa-map-location-dot" aria-hidden="true"></i>`}</span>`
                                        : `<img src="${this._escapeHtml(imageSrc)}" alt="" ${imageStyle ? `style="${this._escapeHtml(imageStyle)}"` : ""}>`}
                                    <div class="fang-history-entry-body">
                                        <div class="fang-history-entry-head">
                                            <div class="fang-history-title-line">
                                                ${primaryRef ? `<span class="fang-history-token-label">${this._escapeHtml(primaryRef.label)}</span>` : ""}
                                                <strong><i class="fas ${this._escapeHtml(category.icon)}"></i> ${this._escapeHtml(entry.title || this._localize("FANG.History.Untitled", "Untitled insight"))}</strong>
                                            </div>
                                            <div class="fang-history-meta">
                                                ${entry.authorName ? (() => { const wer = game.users.get(entry.authorUserId); const label = this._escapeHtml(this._localize("FANG.History.EnteredBy", "Entered by {name}").replace("{name}", this._personLabel(wer, entry.authorName))); return `<span class="fang-history-author" data-tooltip="${label}" aria-label="${label}"><i class="fas fa-pen-nib" aria-hidden="true"></i>${this._personHtml(wer, entry.authorName)}</span>`; })() : ""}
                                                ${entry.gameDate?.time ? `<span class="fang-history-time"><i class="fas fa-clock" aria-hidden="true"></i>${this._escapeHtml(entry.gameDate.time)}</span>` : ""}
                                                <span class="fang-history-category">${this._escapeHtml(category.label)}</span>
                                                ${entry.concealed ? `<span class="fang-history-category fang-history-concealed" data-tooltip="${this._escapeHtml(this._localize("FANG.History.ConcealHint", "Already in the chronicle, but only its author and the GM see it until it is revealed."))}"><i class="fas fa-eye-slash" aria-hidden="true"></i> ${this._escapeHtml(this._localize("FANG.History.Concealed", "Concealed"))}</span>` : ""}
                                            </div>
                                        </div>
                                        ${entry.knownSince?.label ? `<div class="fang-history-learned"><i class="fas fa-clock-rotate-left" aria-hidden="true"></i> ${this._escapeHtml(this._localize("FANG.History.LearnedOn", "Found out on {date}").replace("{date}", entry.knownSince.label))}</div>` : ""}
                                        ${entry.displayText ? `<p class="fang-history-player-text">${this._escapeHtml(entry.displayText)}</p>` : ""}
                                        ${entry.displayGmText ? `<p class="fang-history-gm-text"><i class="fas fa-user-shield" aria-hidden="true"></i> <span>${this._escapeHtml(entry.displayGmText)}</span></p>` : ""}
                                        ${refs}
                                    </div>
                                </div>
                                <div class="fang-history-actions">
                                    ${entry.recapPageId || (canEdit && entry.kind === "flashback") ? `<button type="button" class="fang-icon-btn fang-history-recap" title="${this._escapeHtml(entry.recapPageId ? this._localize("FANG.History.RecapOpen", "Open recap") : this._localize("FANG.History.RecapCreate", "Write recap"))}"><i class="fas fa-book-open"></i></button>` : ""}
                                    ${focusRef ? `<button type="button" class="fang-icon-btn fang-history-focus" data-node-id="${this._escapeHtml(focusRef.id)}" title="${this._escapeHtml(this._localize("FANG.History.Focus", "Focus"))}"><i class="fas fa-crosshairs"></i></button>` : ""}
                                    ${((game.user?.isGM && (entry.concealed || entry.visibility === "players")) || fangView.playerMayEditEntry(entry, game.user?.id)) ? (() => {
                                        // Verdecken und Aufdecken direkt in der Liste, für jede Kategorie: Ein Spieler
                                        // fand den Haken nur im Formular nicht und hielt es für eine Sache des Rückblicks.
                                        const label = this._escapeHtml(entry.concealed
                                            ? this._localize("FANG.History.Reveal", "Reveal")
                                            : this._localize("FANG.History.Conceal", "Conceal"));
                                        return `<button type="button" class="fang-icon-btn fang-history-conceal-toggle" data-concealed="${entry.concealed ? "1" : "0"}" title="${label}" aria-label="${label}" aria-pressed="${entry.concealed ? "true" : "false"}"><i class="fas ${entry.concealed ? "fa-eye" : "fa-eye-slash"}" aria-hidden="true"></i></button>`;
                                    })() : ""}
                                    ${canEdit ? `<button type="button" class="fang-icon-btn fang-history-edit" title="${this._escapeHtml(this._localize("FANG.ContextMenu.Edit", "Edit"))}"><i class="fas fa-pen-to-square"></i></button>` : ""}
                                    ${canDelete ? `<button type="button" class="fang-icon-btn danger fang-history-delete" title="${this._escapeHtml(this._localize("FANG.UI.Delete", "Delete"))}"><i class="fas fa-trash"></i></button>` : ""}
                                </div>
                            </li>`;
                    }).join("")}
                </ol>
            </section>`).join("");

        // A time axis above the log: oldest day at the left, most recent at the right, the way a
        // timeline is read. Every day is a tick on one line, so a whole campaign fits where a row
        // of labelled chips would have overflowed. Ticks keep a minimum spacing rather than
        // squeezing together; past that the axis is dragged or wheeled sideways, without a
        // scrollbar. The label underneath names whatever the pointer or the reading position is on.
        const axisDays = [...dayGroups].reverse();   // oldest first
        const maxCount = Math.max(1, ...axisDays.map(([, entries]) => entries.length));
        const timelineHtml = dayGroups.length > 1 ? `
            <nav class="fang-history-timeline" aria-label="${this._escapeHtml(this._localize("FANG.History.JumpToDay", "Jump to game day"))}">
                <div class="fang-history-axis-scroll">
                    <div class="fang-history-axis">
                        ${axisDays.map(([date, dayEntries]) => {
                            const dayIndex = dayGroups.findIndex(([label]) => label === date);
                            const weight = 6 + Math.round((dayEntries.length / maxCount) * 6);
                            return `<button type="button" class="fang-history-tick" data-day-index="${dayIndex}" data-date="${this._escapeHtml(date)}" data-count="${dayEntries.length}" style="--fang-tick-size: ${weight}px" title="${this._escapeHtml(date)}"><span></span></button>`;
                        }).join("")}
                    </div>
                </div>
                <p class="fang-history-axis-label"><span class="fang-history-axis-date"></span><span class="fang-history-axis-count"></span></p>
            </nav>` : "";

        return `
            <div class="fang-history-log">
                <div class="fang-history-sticky">
                    <header class="fang-history-log-header">
                        <div>
                            <h2>${this._escapeHtml(node ? this._localize("FANG.History.NodeChronicle", "Token Chronicle") : this._localize("FANG.History.Timeline", "Chronicle"))}</h2>
                            ${node ? `<p>${this._escapeHtml(this._getSafeNodeName(node))}</p>` : ""}
                        </div>
                        ${addButton}
                    </header>
                    ${entries.length ? timelineHtml : ""}
                </div>
                ${entries.length ? groupsHtml : empty}
            </div>`;
    }

    _openHistoryDialog({ node = null } = {}) {
        const panelHost = this._getHistoryPanelHost();
        this._closeHistoryPanel();
        // Remember what is on screen so a store change can redraw exactly this view -- and so it
        // knows to leave a half-written entry alone.
        this._historyPanelContext = { mode: "log", nodeId: node?.id || null };
        const panel = document.createElement("div");
        panel.className = "fang-history-canvas-panel";
        panel.innerHTML = `
            <div class="fang-history-canvas-card">
                <button type="button" class="fang-history-canvas-close" title="${this._escapeHtml(this._localize("FANG.UI.ClosePanel", "Close panel"))}"><i class="fas fa-times"></i></button>
                ${this._renderHistoryDialogContent({ node })}
            </div>`;
        panelHost?.appendChild(panel);

        const refresh = () => this._openHistoryDialog({ node });
        panel.querySelector(".fang-history-canvas-close")?.addEventListener("click", () => this._closeHistoryPanel());
        panel.querySelector(".fang-history-add")?.addEventListener("click", () => this._openAddHistoryEntryDialog({ node, refresh }));
        panel.querySelectorAll(".fang-history-edit").forEach(button => {
            button.addEventListener("click", (event) => {
                const entryId = event.currentTarget.closest(".fang-history-entry")?.dataset?.entryId;
                const entry = this._getHistoryStore().entries.find(item => item.id === entryId);
                if (entry) this._openAddHistoryEntryDialog({ node, refresh, entry });
            });
        });
        panel.querySelectorAll(".fang-history-conceal-toggle").forEach(button => {
            button.addEventListener("click", async (event) => {
                const entryId = event.currentTarget.closest(".fang-history-entry")?.dataset?.entryId;
                if (!entryId) return;
                const concealed = event.currentTarget.dataset.concealed !== "1";
                event.currentTarget.disabled = true;
                await this._updateHistoryEntry(entryId, { concealed });
                if (game.user?.isGM) refresh();
            });
        });
        panel.querySelectorAll(".fang-history-delete").forEach(button => {
            button.addEventListener("click", async (event) => {
                const entryId = event.currentTarget.closest(".fang-history-entry")?.dataset?.entryId;
                if (!entryId) return;
                // Deleting a chronicle entry cannot be undone and the button sits right next to
                // "edit", so ask first. The entry's own title makes clear which one is meant.
                const entry = this._getHistoryStore().entries.find(item => item.id === entryId);
                const title = entry?.title || this._localize("FANG.History.Untitled", "Untitled insight");
                const confirmed = await this._openCanvasPrompt({
                    title: this._localize("FANG.Dialogs.DeleteConfirmTitle", "Confirm Deletion"),
                    icon: "fa-trash",
                    body: this._localize("FANG.History.DeleteConfirmBody", "\"{title}\" will be removed from the chronicle for good.").replace("{title}", title),
                    actions: [
                        {
                            id: "delete",
                            label: this._localize("FANG.UI.Delete", "Delete"),
                            icon: "fa-trash",
                            className: "danger",
                            resolve: () => true
                        },
                        {
                            id: "cancel",
                            label: this._localize("FANG.Dialogs.BtnCancel", "Cancel"),
                            icon: "fa-arrow-left",
                            resolve: () => false
                        }
                    ]
                });
                if (!confirmed) return;
                // The page holds someone's prose. Deleting it silently along with a one-line
                // entry would be the kind of loss nobody notices until they look for it.
                if (entry?.recapPageId && game.user?.isGM) {
                    const journal = await this._getChronicleJournal();
                    const page = journal?.pages?.get(entry.recapPageId);
                    if (page) {
                        const auch = await this._openCanvasPrompt({
                            title: this._localize("FANG.History.RecapDeleteTitle", "Delete the recap too?"),
                            icon: "fa-book-open",
                            body: this._localize("FANG.History.RecapDeleteBody", "This entry has a recap page. Keep it, or delete it with the entry?"),
                            actions: [
                                { id: "keep", label: this._localize("FANG.History.RecapKeep", "Keep the page"), icon: "fa-book", resolve: () => false },
                                { id: "both", label: this._localize("FANG.History.RecapDeleteBoth", "Delete both"), icon: "fa-trash", className: "danger", resolve: () => true }
                            ]
                        });
                        if (auch) await page.delete();
                    }
                }
                if (await this._deleteHistoryEntry(entryId)) refresh();
            });
        });
        panel.querySelectorAll(".fang-history-recap").forEach(button => {
            button.addEventListener("click", async (event) => {
                const entryId = event.currentTarget.closest(".fang-history-entry")?.dataset?.entryId;
                if (entryId) await this._openRecapPage(entryId);
            });
        });
        this._wireHistoryTimeline(panel);
        // An add-on may decorate the entries; each <li> carries data-entry-id.
        Hooks.callAll("fang.historyLogRendered", this, panel, { node });
        panel.querySelectorAll(".fang-history-focus").forEach(button => {
            button.addEventListener("click", (event) => {
                const nodeId = event.currentTarget?.dataset?.nodeId;
                const targetNode = this.graphData.nodes.find(n => n.id === nodeId);
                if (targetNode && !this._isNodeHiddenForUser(targetNode, game.user)) {
                    this._closeHistoryPanel();
                    this._focusNodeOnCanvas(targetNode);
                }
            });
        });
    }

    _focusNodeOnCanvas(node) {
        if (!node || !this.canvas || !this.zoom || typeof d3 === "undefined") return;
        const sidebar = this.element ? this.element.querySelector(".sidebar") : null;
        const sidebarWidth = (sidebar && sidebar.style.display !== "none") ? sidebar.getBoundingClientRect().width : 0;
        const canvasBounds = this.canvas.getBoundingClientRect?.();
        const baseWidth = this.width || this.position?.width || canvasBounds?.width || 800;
        const baseHeight = this.height || this.position?.height || canvasBounds?.height || 600;
        const width = Math.max(100, baseWidth - sidebarWidth);
        const height = Math.max(100, baseHeight);
        const scale = Math.max(this.transform?.k || 0.8, 0.85);
        const transform = d3.zoomIdentity
            .translate(width / 2 + sidebarWidth / 2, height / 2)
            .scale(scale)
            .translate(-node.x, -node.y);
        d3.select(this.canvas).transition().duration(600).call(this.zoom.transform, transform);
        this._hoveredNodeId = node.id;
        this.ticked();
        setTimeout(() => {
            if (this._hoveredNodeId === node.id) {
                this._hoveredNodeId = null;
                this.ticked();
            }
        }, 1800);
    }

    /**
     * Normalize/migrate a graph structure in place and return it.
     * Only adopts the result as the live graph when called for our own data — passing a
     * foreign structure (e.g. a freshly read server state during a merge) must never
     * swap out this.graphData underneath us.
     */
    _repairGraphData(graphData = this.graphData) {
        const isLiveGraph = graphData === this.graphData;
        const graph = graphData && typeof graphData === "object" ? graphData : {};
        graph.nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
        graph.links = Array.isArray(graph.links) ? graph.links : [];
        graph.factions = Array.isArray(graph.factions) ? graph.factions.map(f => this._normalizeFaction(f)) : [];

        const nodeIds = new Set(graph.nodes.map(n => n?.id).filter(Boolean));
        graph.links = graph.links.filter(link => {
            const sourceId = this._getLinkEndpointId(link?.source);
            const targetId = this._getLinkEndpointId(link?.target);
            return sourceId && targetId && nodeIds.has(sourceId) && nodeIds.has(targetId);
        });

        const factionIds = new Set(graph.factions.map(f => f.id).filter(Boolean));
        for (const node of graph.nodes) {
            this._setNodeFactionIds(node, this._getNodeFactionIds(node).filter(id => factionIds.has(id)));
            node.conditions = Array.isArray(node.conditions) ? node.conditions : [];
            node.questUuids = Array.isArray(node.questUuids) ? node.questUuids : [];
            node.questUuids = node.questUuids.map(q => ({ ...q, status: q.status || "open" }));
            if (node.showHiddenQuestsToPlayers === undefined) node.showHiddenQuestsToPlayers = true;
            if (node.gmOnly === undefined) node.gmOnly = false;
            if (node.secretKind === undefined) node.secretKind = node.gmOnly ? "secret" : "";
            if (node.zoneId === undefined) node.zoneId = null;
        }

        graph.links.forEach(link => {
            // Stable identity for every link. Nodes and factions have had an id from the
            // start, links were only identified by source+target — which cannot tell two
            // parallel relations apart, and cannot distinguish "label edited" from
            // "deleted and recreated". The merge logic needs that distinction.
            // Migration is silent and additive: old worlds get ids on first load.
            if (!link.id) link.id = foundry.utils.randomID();
            if (link.gmOnly === undefined) link.gmOnly = false;
            if (link.relationshipType === undefined) link.relationshipType = "";
            // "faction" as a relationship type duplicated the faction manager. What those
            // links actually meant was a chain of command, so they become "hierarchy".
            if (link.relationshipType === "faction") link.relationshipType = "hierarchy";
            if (link.questStatus === undefined) link.questStatus = "";
        });

        if (graph.showFactionLines === undefined) graph.showFactionLines = true;
        if (graph.showFactionLegend === undefined) graph.showFactionLegend = true;
        graph.zones = Array.isArray(graph.zones) ? graph.zones.map(zone => this._normalizeZone(zone)) : [];
        graph.relationshipTypes = Array.isArray(graph.relationshipTypes)
            ? graph.relationshipTypes.map(type => this._normalizeRelationshipType(type))
            : this._getDefaultRelationshipTypes();

        // Worlds created before this store the old "faction" type in their own list, so
        // dropping it from the defaults is not enough — rename it there too, and only if
        // "hierarchy" is not already present (never produce a duplicate).
        const legacyFactionType = graph.relationshipTypes.find(t => t.id === "faction");
        if (legacyFactionType) {
            if (graph.relationshipTypes.some(t => t.id === "hierarchy")) {
                graph.relationshipTypes = graph.relationshipTypes.filter(t => t.id !== "faction");
            } else {
                legacyFactionType.id = "hierarchy";
                legacyFactionType.label = this._localize("FANG.RelationshipTypes.Hierarchy", "Hierarchy");
            }
        }
        if (isLiveGraph) this.graphData = graph;
        return graph;
    }

    _onRender(context, options) {
        super._onRender(context, options);
        this._applyVisualTheme();
        this._renderExtensionRailButtons();
        const header = this.element.querySelector(".window-header");
        if (header && !header._fangDragWatch) {
            header._fangDragWatch = true;
            header.addEventListener("pointerdown", () => { this._titleBarHeld = true; });
            window.addEventListener("pointerup", () => { this._titleBarHeld = false; });
        }
        this.element.querySelector("#fangRailGuide")?.addEventListener("click", (event) => {
            event.preventDefault();
            this._closeSidebarPanel();
            this.showGuide(this._activeGuide(), { force: true });
        });
        this._updateEmptyHint();
        if (!this._guideOffered) { this._guideOffered = true; this.showGuide(this._activeGuide()); }
        Hooks.callAll("fang.appRendered", this);

        const monitorName = game.settings.get("fang", "monitorDisplayName").toLowerCase();

        // 1. UI Setup (Pre-D3 Dimensions)
        // Manage Sidebar visibility and Fullscreen classes first
        if (!game.user.isGM) {
            const sidebar = this.element.querySelector(".sidebar");
            if (sidebar) {
                const isMonitor = game.user.name.toLowerCase().includes(monitorName);
                sidebar.style.display = !isMonitor ? "flex" : "none";
                const gmControls = sidebar.querySelectorAll(".gm-only");
                gmControls.forEach(el => el.style.display = "none");
            }
            if (game.user.name.toLowerCase().includes(monitorName)) {
                this.element.classList.add("fang-fullscreen-player");
                document.body.classList.add("fang-monitor");

                // --- FIX: Hide ALL Foundry UI containers via JS (Theorie C) ---
                ["#ui-bottom", "#hotbar", "#players", "#ui-top", "#ui-left", "#ui-right", "#navigation", "#controls", "#sidebar"].forEach(sel => {
                    const el = document.querySelector(sel);
                    if (el) el.style.setProperty("display", "none", "important");
                });
                // Reset any body padding/margin that Foundry might apply
                document.body.style.setProperty("padding", "0", "important");
                document.body.style.setProperty("margin", "0", "important");
                document.body.style.setProperty("overflow", "hidden", "important");

                // --- Force fullscreen styles on the app element ---
                this._applyMonitorFullscreenStyles();

                // --- FIX: Force window-content to fill (Theorie B) ---
                const windowContent = this.element.querySelector(".window-content");
                if (windowContent) {
                    windowContent.style.setProperty("height", "100%", "important");
                    windowContent.style.setProperty("max-height", "none", "important");
                    windowContent.style.setProperty("min-height", "100%", "important");
                    windowContent.style.setProperty("padding", "0", "important");
                    windowContent.style.setProperty("margin", "0", "important");
                    windowContent.style.setProperty("overflow", "hidden", "important");
                }

                // --- FIX: MutationObserver to guard against Foundry resetting styles ---
                if (this._monitorStyleObserver) this._monitorStyleObserver.disconnect();
                this._monitorStyleObserver = new MutationObserver(() => {
                    if (game.user.name.toLowerCase().includes(monitorName)) {
                        this._applyMonitorFullscreenStyles();
                    }
                });
                this._monitorStyleObserver.observe(this.element, {
                    attributes: true,
                    attributeFilter: ["style"]
                });

                // Auto-zoom to fit after a short delay to ensure canvas resized
                setTimeout(() => this.zoomToFit(false), 200);
            } else {
                document.body.classList.remove("fang-monitor");
            }
        }

        // 2. Re-initialize D3 and Canvas context
        this._initD3();
        this._rebuildSearchMatches();

        // Rotating a tablet or opening its keyboard changes how much room there is. Re-clamp,
        // or the window keeps a height the screen no longer has.
        if (!this._viewportFitHandler) {
            this._viewportFitHandler = foundry.utils.debounce(() => {
                if (this.rendered) this.setPosition({});
            }, 120);
            window.addEventListener("resize", this._viewportFitHandler);
            window.addEventListener("orientationchange", this._viewportFitHandler);
            // Opening or folding Foundry's sidebar moves the edge the window has to keep to.
            this._sidebarFitHook = Hooks.on("collapseSidebar", () => setTimeout(() => this._viewportFitHandler?.(), 250));
        }

        // Manage ResizeObserver
        if (this._resizeObserver) this._resizeObserver.disconnect();
        const canvasContainer = this.element.querySelector(".canvas-container");
        this._resizeObserver = new ResizeObserver(() => this.resizeCanvas());
        this._resizeObserver.observe(canvasContainer);

        // 3. Re-attach Event Listeners (Universal)
        // The old editor sidebar (link form, delete dropdown, inline link editor) is gone —
        // it had been display:none for ages. Connecting runs through the canvas tools,
        // deleting through the right-click menu.
        const btnCanvasQuickConnect = this.element.querySelector("#btnCanvasQuickConnect");
        if (btnCanvasQuickConnect) btnCanvasQuickConnect.addEventListener("click", this._onToggleQuickConnectMode.bind(this));
        const btnCanvasAddPlaceholder = this.element.querySelector("#btnCanvasAddPlaceholder");
        if (btnCanvasAddPlaceholder) btnCanvasAddPlaceholder.addEventListener("click", this._onAddPlaceholder.bind(this));
        const btnManageFactions = this.element.querySelector("#btnManageFactions");
        if (btnManageFactions) btnManageFactions.addEventListener("click", this._onManageFactions.bind(this));

        const btnToggleLock = this.element.querySelector("#btnToggleLock");
        if (btnToggleLock) btnToggleLock.addEventListener("click", this._onToggleEditLock.bind(this));

        const btnForceRelease = this.element.querySelector("#btnForceRelease");
        if (btnForceRelease) btnForceRelease.addEventListener("click", this._onForceReleaseLock.bind(this));

        const canvas = this.element.querySelector("#graphCanvas");
        canvas.addEventListener("click", this._onCanvasClick.bind(this));
        canvas.addEventListener("dblclick", this._onCanvasDoubleClick.bind(this));
        canvas.addEventListener("pointerdown", this._onCanvasPointerDown.bind(this));
        canvas.addEventListener("pointermove", this._onCanvasPointerMove.bind(this));
        canvas.addEventListener("pointerup", this._onCanvasPointerUp.bind(this));
        canvas.addEventListener("pointercancel", this._onCanvasPointerCancel.bind(this));

        // 4. Update Lock UI status
        this._updateLockUI();
        canvas.addEventListener("contextmenu", this._onCanvasRightClick.bind(this));
        canvas.addEventListener("mousemove", this._handleCanvasMouseMove.bind(this));

        // (The old tab-bar wiring lived here. The tab bar had been display:none for ages —
        //  the rail replaced it — so this only ever bound listeners to nothing.)

        // Drag & Drop Listeners
        canvasContainer.addEventListener("dragover", this._onDragOver.bind(this));
        canvasContainer.addEventListener("drop", this._onDrop.bind(this));

        // Export / Import Listeners
        const btnExport = this.element.querySelector("#btnExportGraph");
        if (btnExport) btnExport.addEventListener("click", this._onExportGraph.bind(this));
        const inputImport = this.element.querySelector("#importFile");
        if (inputImport) inputImport.addEventListener("change", this._onImportGraph.bind(this));

        // Select Changes (Sync Sidebar)
        const deleteSelect = this.element.querySelector("#deleteSelect");
        if (deleteSelect) {
            deleteSelect.addEventListener("change", (e) => {
                const val = e.target.value;
                if (!val) return;
                const [type, id] = val.split("|").map(s => s.trim());
            });
        }

        const searchInput = this.element.querySelector("#fangSearchInput");
        const searchIsolate = this.element.querySelector("#fangSearchIsolate");
        const searchClear = this.element.querySelector("#fangSearchClear");
        const btnToggleSearchOverlay = this.element.querySelector("#btnToggleSearchOverlay");
        this._setSearchUiVisible(this._searchUiVisible);

        if (searchInput) {
            searchInput.value = this._searchQuery;
            searchInput.addEventListener("input", (e) => {
                this._searchQuery = e.target.value || "";
                this._rebuildSearchMatches();
                this.ticked();
            });
        }
        if (searchIsolate) {
            searchIsolate.checked = !!this._searchIsolate;
            searchIsolate.addEventListener("change", (e) => {
                this._searchIsolate = !!e.target.checked;
                this.ticked();
            });
        }
        if (searchClear) {
            searchClear.addEventListener("click", () => {
                this._clearSearchState();
                this._setSearchUiVisible(false);
            });
        }
        if (btnToggleSearchOverlay) {
            btnToggleSearchOverlay.addEventListener("click", () => {
                if (this._searchUiVisible) {
                    this._clearSearchState();
                    this._setSearchUiVisible(false);
                } else {
                    this._setSearchUiVisible(true, { focus: true });
                }
            });
        }

        const railSearch = this.element.querySelector("#fangRailSearch");
        if (railSearch) railSearch.addEventListener("click", () => {
            this._setSearchUiVisible(!this._searchUiVisible, { focus: true });
        });

        // Affiliation: faction ("who does someone belong to") and location ("where is
        // someone") are siblings, so managing and grouping by either lives in one panel.
        // It used to be scattered: factions opened a dialog straight from the rail, the
        // location manager sat under Advanced, and the two grouping buttons under View.
        const railAffiliation = this.element.querySelector("#fangRailAffiliation");
        if (railAffiliation) railAffiliation.addEventListener("click", () => this._openSidebarPanel("affiliation"));

        const railPresentation = this.element.querySelector("#fangRailPresentation");
        if (railPresentation) railPresentation.addEventListener("click", () => this._openSidebarPanel("view"));

        const railHistory = this.element.querySelector("#fangRailHistory");
        if (railHistory) railHistory.addEventListener("click", (event) => {
            event.preventDefault();
            this._closeSidebarPanel();
            this._openHistoryDialog();
        });

        const railManage = this.element.querySelector("#fangRailManage");
        if (railManage) railManage.addEventListener("click", () => { this._closeSidebarPanel(); this.openSettingsWindow(); });

        // 4. GM-specific or Player-specific Logic
        if (game.user.isGM) {
            // GM-only Event Listeners
            const btnShare = this.element.querySelector("#btnShareGraph");
            if (btnShare) btnShare.addEventListener("click", this._onShareGraph.bind(this));

            const btnShareMonitor = this.element.querySelector("#btnShareGraphMonitor");
            if (btnShareMonitor) btnShareMonitor.addEventListener("click", this._onShareGraphMonitor.bind(this));

            const btnCloseRemote = this.element.querySelector("#btnCloseGraphRemote");
            if (btnCloseRemote) btnCloseRemote.addEventListener("click", this._onCloseGraphRemote.bind(this));

            const btnCloseMonitor = this.element.querySelector("#btnCloseGraphMonitor");
            if (btnCloseMonitor) btnCloseMonitor.addEventListener("click", this._onCloseGraphMonitor.bind(this));

            const btnCenter = this.element.querySelector("#btnCenterGraph");
            if (btnCenter) btnCenter.addEventListener("click", (e) => {
                e.preventDefault();
                this.zoomToFit(true);
                game.socket.emit("module.fang", { action: "centerGraph" });
            });

            // Grouping is one exclusive mode, not two independent actions — a segmented
            // control says that on its own, where two buttons said nothing about being
            // mutually exclusive or which one was currently on.
            this.element.querySelectorAll(".fang-segment[data-grouping]").forEach(segment => {
                segment.addEventListener("click", (e) => {
                    e.preventDefault();
                    this._setGroupingMode(segment.dataset.grouping);
                });
            });

            // Faction lines: the primary way factions are shown, so the switch belongs
            // next to the faction manager rather than buried in a dialog.
            const cbShowFactionLines = this.element.querySelector("#cbShowFactionLines");
            if (cbShowFactionLines) {
                cbShowFactionLines.checked = this.graphData.showFactionLines !== false;
                cbShowFactionLines.addEventListener("change", async (e) => {
                    this.graphData.showFactionLines = !!e.target.checked;
                    this.ticked();
                    await this.saveData();
                });
            }

            const cbShowFactionLegend = this.element.querySelector("#cbShowFactionLegend");
            if (cbShowFactionLegend) {
                cbShowFactionLegend.checked = this.graphData.showFactionLegend !== false;
                cbShowFactionLegend.addEventListener("change", async (e) => {
                    this.graphData.showFactionLegend = !!e.target.checked;
                    this.ticked();
                    await this.saveData();
                });
            }

            const cbSyncCamera = this.element.querySelector("#cbSyncCamera");
            if (cbSyncCamera) {
                cbSyncCamera.checked = this._isSyncCameraActive;
                cbSyncCamera.addEventListener("change", (e) => {
                    this._isSyncCameraActive = e.target.checked;
                    ui.notifications.info(game.i18n.localize(this._isSyncCameraActive ? "FANG.Messages.SpectatorEnabled" : "FANG.Messages.SpectatorDisabled"));
                    const indicator = this.element.querySelector("#spectator-active-indicator");
                    if (indicator) indicator.classList.toggle("active", this._isSyncCameraActive);
                });
            }

            // Background Configuration
            const btnOpenBgConfig = this.element.querySelector("#btnOpenBackgroundConfig");
            if (btnOpenBgConfig) {
                btnOpenBgConfig.addEventListener("click", () => {
                    new FangBackgroundConfig(this).render({ force: true });
                });
            }

            const btnManageZones = this.element.querySelector("#btnManageZones");
            if (btnManageZones) btnManageZones.addEventListener("click", () => this._onManageZones());
        } else {
            setTimeout(() => this.resizeCanvas(), 50);
        }

        this._updateGroupByFactionButtonState();
        this._updateQuickConnectButtonState();

        // Apply background initially for all users
        this._applyBackground();

        // Spotlight Overlay Close
        const spotlightCloses = this.element.querySelectorAll(".narrative-close");
        spotlightCloses.forEach(btn => {
            btn.addEventListener("click", () => this.stopSpotlight());
        });
    }

    _applyVisualTheme(themeVariant = null) {
        const container = this.element?.querySelector?.(".fang-app-container");
        if (!container) return;
        const selectedTheme = themeVariant ?? game.settings.get("fang", "themeVariant");
        const normalizedTheme = selectedTheme === "cyberpunk" ? "cyberpunk" : "fantasy";
        container.classList.toggle("fang-theme-cyberpunk", normalizedTheme === "cyberpunk");
        container.dataset.fangTheme = normalizedTheme;
    }

    _onClose(options) {
        // Opened by the GM on this screen or not, the next opening is this user's own.
        this._openedRemotely = false;
        this._guideOffered = false;
        this._releaseMyLock();
        document.body.classList.remove("fang-monitor");
        if (this._resizeObserver) this._resizeObserver.disconnect();
        if (this._monitorStyleObserver) this._monitorStyleObserver.disconnect();

        // Restore Foundry UI containers if we hid them
        ["#ui-bottom", "#hotbar", "#players", "#ui-top", "#ui-left", "#ui-right", "#navigation", "#controls", "#sidebar"].forEach(sel => {
            const el = document.querySelector(sel);
            if (el) el.style.removeProperty("display");
        });
        document.body.style.removeProperty("padding");
        document.body.style.removeProperty("margin");
        document.body.style.removeProperty("overflow");

        if (this._viewportFitHandler) {
            window.removeEventListener("resize", this._viewportFitHandler);
            window.removeEventListener("orientationchange", this._viewportFitHandler);
            this._viewportFitHandler = null;
            if (this._sidebarFitHook) { Hooks.off("collapseSidebar", this._sidebarFitHook); this._sidebarFitHook = null; }
        }

        super._onClose(options);
    }

    setPosition(position = {}) {
        if (game.user.name.toLowerCase().includes("monitor")) {
            // Force absolute fullscreen for Monitor to avoid Foundry UI offsets
            return this;
        }
        return super.setPosition(this._fitPositionToViewport(position));
    }

    /**
     * Keep the window inside what the browser actually shows.
     *
     * The defaults are 1400x950, which is more than a tablet in landscape has left once the
     * browser's own chrome is subtracted. The lower edge of the window then sits below the
     * screen -- and with it the footer of the in-window editor, the one holding Save. Nothing
     * scrolls it into view either: that overlay is anchored to the window, not to the page, so
     * players simply could not save. Shrinking is the fix; the panel bodies scroll on their own.
     */
    _fitPositionToViewport(position = {}) {
        const margin = 12;
        // Foundry's sidebar on the right (actors, items, chat) stays usable: the window ends
        // where it begins, open or folded. Dragging an actor in from there is the main way to
        // fill the graph, and a window lying over it made exactly that impossible.
        // Someone dragging the window by its title bar puts it where they want, over the
        // sidebar too; only the screen edge holds it. The rule is for opening and resizing.
        // Foundry sends the whole position while the title bar is dragged, width and height
        // included, so what tells a drag apart is the hand on the title bar (see _onRender).
        const dragged = !!this._titleBarHeld;
        // Only the sidebar itself counts: the column around it can hold widgets of other
        // modules (a calendar, say) that reach far into the screen. And it never takes more
        // than 40 % of the width from FANG; on a narrow screen FANG may lie over it.
        const sidebar = document.getElementById("sidebar")?.getBoundingClientRect?.();
        const sidebarLeft = sidebar && sidebar.width > 0 ? sidebar.left : NaN;
        const rightEdge = !dragged && Number.isFinite(sidebarLeft) && sidebarLeft >= window.innerWidth * 0.6
            ? Math.min(window.innerWidth, sidebarLeft) : window.innerWidth;
        const maxWidth = Math.max(320, rightEdge - margin * 2);
        const maxHeight = Math.max(320, window.innerHeight - margin * 2);
        const fitted = { ...position };
        const width = Number.isFinite(fitted.width) ? fitted.width : this.position?.width;
        const height = Number.isFinite(fitted.height) ? fitted.height : this.position?.height;

        if (Number.isFinite(width) && width > maxWidth) fitted.width = maxWidth;
        if (Number.isFinite(height) && height > maxHeight) fitted.height = maxHeight;
        // A window that had to shrink is as wide or tall as the screen allows, so its only
        // valid origin is the margin. Leaving the old offset would push it back off the edge.
        if (fitted.width === maxWidth) fitted.left = margin;
        if (fitted.height === maxHeight) fitted.top = margin;
        // A window that fits but stands too far right moves left until it clears the sidebar.
        const left = Number.isFinite(fitted.left) ? fitted.left : this.position?.left;
        const finalWidth = Number.isFinite(fitted.width) ? fitted.width : width;
        if (Number.isFinite(left) && Number.isFinite(finalWidth) && left + finalWidth > rightEdge - margin) {
            fitted.left = Math.max(margin, rightEdge - margin - finalWidth);
        }
        return fitted;
    }

    /** Override _updatePosition to prevent Foundry from constraining window dimensions for Monitor */
    _updatePosition(position) {
        if (game.user.name.toLowerCase().includes("monitor")) {
            // Do NOT let Foundry constrain the window - we handle positioning ourselves
            return;
        }
        return super._updatePosition(position);
    }

    /** Apply fullscreen styles to the monitor element. Called from _onRender and the MutationObserver. */
    _applyMonitorFullscreenStyles() {
        const el = this.element;
        if (!el) return;
        el.style.setProperty("display", "flex", "important");
        el.style.setProperty("visibility", "visible", "important");
        el.style.setProperty("opacity", "1", "important");
        el.style.setProperty("position", "fixed", "important");
        el.style.setProperty("top", "0", "important");
        el.style.setProperty("bottom", "0", "important");
        el.style.setProperty("left", "0", "important");
        el.style.setProperty("right", "0", "important");
        el.style.setProperty("width", "100vw", "important");
        el.style.setProperty("height", "100vh", "important");
        el.style.setProperty("max-height", "none", "important");
        el.style.setProperty("max-width", "none", "important");
        el.style.setProperty("min-height", "100vh", "important");
        el.style.setProperty("min-width", "100vw", "important");
        el.style.setProperty("z-index", "200000", "important");
        el.style.setProperty("margin", "0", "important");
        el.style.setProperty("padding", "0", "important");
        el.style.setProperty("inset", "0", "important");
    }

    async #loadD3() {
        return new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = "https://d3js.org/d3.v7.min.js";
            script.onload = () => resolve();
            script.onerror = () => reject(new Error("Failed to load D3.js"));
            document.head.appendChild(script);
        });
    }

    // --- Data Management ---

    async getJournalEntry() {
        let entry = game.journal.getName("FANG Graph");
        if (!entry) {
            if (game.user.isGM) {
                // 1. Ensure the dedicated folder exists
                const folderName = game.i18n.localize("FANG.Journal.FolderName") || "FANG - Do Not Delete";
                let folder = game.folders.find(f => f.name === folderName && f.type === "JournalEntry");

                if (!folder) {
                    folder = await Folder.create({
                        name: folderName,
                        type: "JournalEntry",
                        color: "#8b0000" // Dark red logic
                    });
                }

                // 2. Create the FANG Graph Journal inside the folder
                entry = await JournalEntry.create({
                    name: "FANG Graph",
                    folder: folder ? folder.id : null,
                    ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER }
                });

                // 3. Create the initial Warning / Info Page
                await JournalEntryPage.create({
                    name: game.i18n.localize("FANG.Journal.Title") || "About FANG",
                    type: "text",
                    text: {
                        content: `
                        <div style="background: rgba(139, 0, 0, 0.1); border: 2px solid #8b0000; padding: 10px; text-align: center; margin-bottom: 20px; border-radius: 5px;">
                            <h2 style="color: #8b0000; margin-top: 0;"><i class="fas fa-exclamation-triangle"></i> ${game.i18n.localize("FANG.Journal.WarningTitle")} <i class="fas fa-exclamation-triangle"></i></h2>
                            <p><strong>${game.i18n.localize("FANG.Journal.WarningText")}</strong></p>
                        </div>
                        <h2 style="border-bottom: 2px solid var(--fang-accent-gold); padding-bottom: 5px;">${game.i18n.localize("FANG.Journal.Header")}</h2>
                        <p>${game.i18n.localize("FANG.Journal.Desc1")}</p>
                        <p><strong>${game.i18n.localize("FANG.Journal.Desc2")}</strong></p>
                        <hr>
                        <div style="text-align: center; margin-top: 20px;">
                            <a class="content-link fang-open-btn" style="cursor: pointer; font-size: 1.2em; padding: 10px; background: #8b0000; color: white; border: 1px solid #d4af37; border-radius: 5px; display: inline-block; min-width: 250px;">
                                <i class="fas fa-project-diagram"></i> ${game.i18n.localize("FANG.Journal.OpenBtn")}
                            </a>
                        </div>
                        `
                    }
                }, { parent: entry });

                ui.notifications.info(game.i18n.localize("FANG.Messages.JournalInitSuccess"));
            } else {
                ui.notifications.warn(game.i18n.localize("FANG.Messages.JournalMissing"));
                return null;
            }
        }
        return entry;
    }

    async loadData() {
        const entry = await this.getJournalEntry();
        // The merge baseline has to be what was actually stored, *before* migrations run.
        // Taking it after migrating makes every migration look like "someone else changed
        // this" on the next save — the merge then prefers the stored (unmigrated) value
        // and quietly undoes the migration. Measured: the faction->hierarchy rename was
        // reverted on every single save until this was fixed.
        const storedBeforeMigration = entry?.getFlag("fang", "graphData") ?? null;
        if (entry) {
            const data = storedBeforeMigration;
            if (data) {
                this.graphData = foundry.utils.duplicate(data);

                // --- Migration Logic ---
                // Rename 'groups' array to 'factions'
                if (this.graphData.groups && !this.graphData.factions) {
                    this.graphData.factions = this.graphData.groups;
                    delete this.graphData.groups;
                }

                if (!this.graphData.factions) this.graphData.factions = [];
                this.graphData.factions = this.graphData.factions.map(f => this._normalizeFaction(f));

                // Old shapes into the list. 'groupIds' was a list once already, so this time
                // it is kept whole instead of collapsed onto its first entry.
                this.graphData.nodes.forEach(node => {
                    if (Array.isArray(node.groupIds) && !node.factionId && !node.factionIds?.length) {
                        this._setNodeFactionIds(node, node.groupIds);
                        delete node.groupIds;
                    } else if (node.groupId && !node.factionId && !node.factionIds?.length) {
                        this._setNodeFactionIds(node, [node.groupId]);
                        delete node.groupId;
                    } else if (!Array.isArray(node.factionIds)) {
                        this._setNodeFactionIds(node, node.factionId ? [node.factionId] : []);
                    }
                    delete node.groupIds;
                    delete node.groupId;
                });

                // Ensure factions have X/Y positions for drawing hubs
                this.graphData.factions.forEach(f => {
                    if (f.x === undefined || f.y === undefined) {
                        f.x = (this.width || 800) / 2 + (Math.random() - 0.5) * 150;
                        f.y = (this.height || 600) / 2 + (Math.random() - 0.5) * 150;
                    }
                });

                // Migration: Identity & Conditions fields
                this.graphData.nodes.forEach(node => {
                    if (!node.originalName) node.originalName = node.name;
                    if (node.actorId === undefined) node.actorId = game.actors.get(node.id) ? node.id : null;
                    if (node.isPlaceholder === undefined) node.isPlaceholder = !node.actorId;
                    if (node.placeholderType === undefined) node.placeholderType = node.isPlaceholder ? "legacy" : null;
                    if (node.img === undefined || node.img === null) node.img = null;
                    node.img = normalizeLegacyPlaceholderImagePath(node.img);
                    if (node.hidden === undefined) node.hidden = false;
                    if (!node.displayName) node.displayName = "";
                    if (node.playerNotes === undefined) node.playerNotes = "";
                    if (node.showHiddenQuestsToPlayers === undefined) node.showHiddenQuestsToPlayers = true;
                    if (!node.conditions) node.conditions = [];
                    // Migration: Journal linking fields
                    if (node.playerLorePageId === undefined) node.playerLorePageId = null;
                    if (node.journalUuid === undefined) node.journalUuid = null;
                    // Migration: questUuid (single) -> questUuids (array)
                    if (node.questUuid !== undefined && !node.questUuids) {
                        node.questUuids = node.questUuid ? [{ uuid: node.questUuid, name: node._questJournalName || "Quest Journal", visibleToPlayers: true }] : [];
                        delete node.questUuid;
                        delete node._questJournalName;
                    }
                    if (!node.questUuids) node.questUuids = [];
                    node.questUuids = node.questUuids.map(q => this._normalizeQuestRef(q));
                });

                if (this.graphData.showFactionLines === undefined) {
                    this.graphData.showFactionLines = true;
                }
                if (this.graphData.showFactionLegend === undefined) {
                    this.graphData.showFactionLegend = true;
                }
            } else {
                this.graphData = { nodes: [], links: [], factions: [] };
            }
        } else {
            this.graphData = { nodes: [], links: [], factions: [] };
        }

        if (!this.graphData.factions) this.graphData.factions = [];
        this.graphData.factions = this.graphData.factions.map(f => this._normalizeFaction(f));
        this._repairGraphData();

        // Baseline for the merge: the stored state as it was, not what our migrations
        // just made of it — see the comment at the top of this method.
        // Must be set *before* the DiploGlass sync, because that can trigger a save —
        // which would then merge against a missing baseline and take our whole graph
        // as "changed by us".
        this._setBaseline(storedBeforeMigration ?? this._buildExportData());

        await this._syncDiploGlassFactions({ saveIfChanged: true, triggerSync: true });
    }

    _getDiploGlassMetaFromFaction(sourceFaction) {
        return {
            journalId: sourceFaction?.journalId ?? null,
            rollTableId: sourceFaction?.rollTableId ?? null,
            steps: Number.isFinite(sourceFaction?.steps) ? Number(sourceFaction.steps) : null,
            usePerPlayerReputation: typeof sourceFaction?.usePerPlayerReputation === "boolean"
                ? sourceFaction.usePerPlayerReputation
                : null
        };
    }

    _getDiploGlassColor(seed) {
        const str = String(seed ?? "");
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) - hash) + str.charCodeAt(i);
            hash |= 0;
        }
        const colorInt = (Math.abs(hash * 2654435761) % 0xFFFFFF) || 0x8b5e3c;
        return `#${colorInt.toString(16).padStart(6, "0")}`;
    }

    async _syncDiploGlassFactions({ saveIfChanged = true, triggerSync = true } = {}) {
        if (!game.user.isGM) return false;
        if (!game.settings.get("fang", "diploglassOneWaySync")) return false;
        if (!game.modules.get("diploglass")?.active) return false;

        let rawFactions;
        let playerReputations;
        let globalPerPlayerMode = true;
        try {
            rawFactions = game.settings.get("diploglass", "factions") || {};
            playerReputations = game.settings.get("diploglass", "playerReputations") || {};
            globalPerPlayerMode = !!game.settings.get("diploglass", "usePerPlayerReputation");
        } catch (err) {
            console.warn("FANG | Could not read DiploGlass factions for sync", err);
            return false;
        }

        const sourceFactions = Object.values(rawFactions).filter((f) => {
            if (!f || typeof f !== "object") return false;
            if (!f.id) return false;
            return typeof f.name === "string" && f.name.trim().length > 0;
        });

        const existingFactions = Array.isArray(this.graphData.factions) ? this.graphData.factions : [];
        let nextFactions = [...existingFactions];
        const factionById = new Map(nextFactions.map((f) => [f.id, f]));
        const importedByExternalId = new Map(
            nextFactions
                .filter((f) => f?.externalSource?.module === "diploglass" && f?.externalSource?.id != null)
                .map((f) => [String(f.externalSource.id), f])
        );
        const seenExternalIds = new Set();
        let changed = false;

        for (const source of sourceFactions) {
            const externalId = String(source.id);
            const sourceName = String(source.name).trim();
            const sourceIcon = source.icon || null;
            const nextMeta = this._getDiploGlassMetaFromFaction(source);
            seenExternalIds.add(externalId);

            const existing = importedByExternalId.get(externalId);
            if (existing) {
                if (existing.name !== sourceName) {
                    existing.name = sourceName;
                    changed = true;
                }
                if ((existing.icon || null) !== sourceIcon) {
                    existing.icon = sourceIcon;
                    changed = true;
                }
                if (!existing.color) {
                    existing.color = this._getDiploGlassColor(externalId);
                    changed = true;
                }
                if (existing.x === undefined || existing.y === undefined) {
                    existing.x = (this.width || 800) / 2 + (Math.random() - 0.5) * 150;
                    existing.y = (this.height || 600) / 2 + (Math.random() - 0.5) * 150;
                    changed = true;
                }

                const prevSource = existing.externalSource || null;
                const nextSource = { module: "diploglass", id: externalId };
                if (JSON.stringify(prevSource) !== JSON.stringify(nextSource)) {
                    existing.externalSource = nextSource;
                    changed = true;
                }

                const prevMeta = existing.externalMeta || null;
                if (JSON.stringify(prevMeta) !== JSON.stringify(nextMeta)) {
                    existing.externalMeta = nextMeta;
                    changed = true;
                }
            } else {
                const newFaction = {
                    id: foundry.utils.randomID(),
                    name: sourceName,
                    icon: sourceIcon,
                    color: this._getDiploGlassColor(externalId),
                    description: "",
                    playerVisible: true,
                    showInLegendForPlayers: true,
                    showLinesForPlayers: true,
                    x: (this.width || 800) / 2 + (Math.random() - 0.5) * 150,
                    y: (this.height || 600) / 2 + (Math.random() - 0.5) * 150,
                    externalSource: { module: "diploglass", id: externalId },
                    externalMeta: nextMeta
                };
                nextFactions.push(newFaction);
                factionById.set(newFaction.id, newFaction);
                changed = true;
            }
        }

        const staleImportedFactionIds = new Set(
            nextFactions
                .filter((f) => f?.externalSource?.module === "diploglass")
                .filter((f) => !seenExternalIds.has(String(f.externalSource.id)))
                .map((f) => f.id)
        );

        if (staleImportedFactionIds.size > 0) {
            const before = nextFactions.length;
            nextFactions = nextFactions.filter((f) => !staleImportedFactionIds.has(f.id));
            if (nextFactions.length !== before) changed = true;
            factionById.clear();
            nextFactions.forEach((f) => factionById.set(f.id, f));

            for (const node of (this.graphData.nodes || [])) {
                if (this._getNodeFactionIds(node).some(id => staleImportedFactionIds.has(id))) {
                    this._setNodeFactionIds(node, this._getNodeFactionIds(node).filter(id => !staleImportedFactionIds.has(id)));
                    changed = true;
                }
            }
        }

        // Optional actor/token assignment from DiploGlass per-character reputation:
        // choose the faction with the highest positive reputation value.
        const assignmentMinValue = 1;
        const diploExternalToFangId = new Map(
            nextFactions
                .filter((f) => f?.externalSource?.module === "diploglass" && f?.externalSource?.id != null)
                .filter((f) => {
                    const sourceFaction = rawFactions?.[String(f.externalSource.id)];
                    const usePerPlayer = (typeof sourceFaction?.usePerPlayerReputation === "boolean")
                        ? sourceFaction.usePerPlayerReputation
                        : globalPerPlayerMode;
                    return !!usePerPlayer;
                })
                .map((f) => [String(f.externalSource.id), f.id])
        );

        for (const node of (this.graphData.nodes || [])) {
            if (!node?.actorId || node?.isPlaceholder) continue;
            const actor = game.actors?.get?.(node.actorId) ?? null;

            const repBuckets = [];
            const directActorRep = playerReputations?.[node.actorId];
            if (directActorRep && typeof directActorRep === "object") {
                repBuckets.push(directActorRep);
            }

            if (actor?.ownership && typeof actor.ownership === "object") {
                for (const [ownerId, level] of Object.entries(actor.ownership)) {
                    if (Number(level) < 3) continue;
                    const ownerRep = playerReputations?.[ownerId];
                    if (ownerRep && typeof ownerRep === "object") {
                        repBuckets.push(ownerRep);
                    }
                }
            }

            const bestByExternalId = new Map();
            for (const bucket of repBuckets) {
                for (const [externalIdRaw, valueRaw] of Object.entries(bucket)) {
                    const externalId = String(externalIdRaw);
                    if (!diploExternalToFangId.has(externalId)) continue;
                    const value = Number(valueRaw);
                    if (!Number.isFinite(value)) continue;
                    const prev = bestByExternalId.get(externalId);
                    if (prev === undefined || value > prev) {
                        bestByExternalId.set(externalId, value);
                    }
                }
            }

            let bestExternalId = null;
            let bestValue = -Infinity;
            for (const [externalId, value] of bestByExternalId.entries()) {
                if (value > bestValue) {
                    bestValue = value;
                    bestExternalId = externalId;
                }
            }

            const nextFactionId = (bestExternalId && bestValue >= assignmentMinValue)
                ? diploExternalToFangId.get(bestExternalId)
                : null;
            const currentFaction = node.factionId ? factionById.get(node.factionId) : null;
            const currentIsDiploFaction = currentFaction?.externalSource?.module === "diploglass";

            if (nextFactionId) {
                // The sync owns the faction it brought and nothing else. Replacing the whole
                // list would throw away memberships someone set by hand in FANG.
                if (this._getPrimaryFactionId(node) !== nextFactionId) {
                    this._setNodeFactionIds(node, [nextFactionId,
                        ...this._getNodeFactionIds(node).filter(id => id !== nextFactionId && !factionById.get(id)?.diploglassId)]);
                    changed = true;
                }
            } else if (currentIsDiploFaction && node.factionId) {
                this._setNodeFactionIds(node, this._getNodeFactionIds(node).filter(id => id !== node.factionId));
                changed = true;
            }
        }

        if (!changed) return false;

        this.graphData.factions = nextFactions;
        if (saveIfChanged) {
            await this.saveData(triggerSync);
        }
        return true;
    }

    /**
     * Build the persistable snapshot of the current graph.
     *
     * Deny-list approach: everything in graphData is persisted except live runtime
     * fields (see FANG_RUNTIME_* above). Previously this was a hand-maintained
     * allow-list, which silently dropped every field a new feature added — zones,
     * relationship types, secret flags and quest status were all lost on reload.
     */
    _buildExportData() {
        const exportData = {};

        // 1. Top-level scalars/arrays (zones, relationshipTypes, showFactionLines, ...)
        //    Collections with runtime state are handled separately below.
        for (const [key, value] of Object.entries(this.graphData)) {
            if (["nodes", "links", "factions"].includes(key)) continue;
            if (value === undefined) continue;
            exportData[key] = foundry.utils.duplicate(value);
        }

        // 2. Nodes — strip d3 state and the cached HTMLImageElement.
        exportData.nodes = this.graphData.nodes.map(n => this._serializeForStorage(n, FANG_RUNTIME_NODE_FIELDS));

        // 3. Links — d3 replaces source/target with live node objects, which would be
        //    circular. Normalize back to plain ids before cloning.
        exportData.links = this.graphData.links
            .map(l => {
                const clean = this._serializeForStorage(l, [...FANG_RUNTIME_LINK_FIELDS, "source", "target"]);
                clean.source = this._getLinkEndpointId(l.source);
                clean.target = this._getLinkEndpointId(l.target);
                return clean;
            })
            .filter(l => l.source && l.target);

        // 4. Factions
        exportData.factions = this.graphData.factions.map(f => this._serializeForStorage(f, FANG_RUNTIME_FACTION_FIELDS));

        // 5. Mark the schema we wrote, so a merge can tell whether the other side speaks
        //    the same language (see FANG_GRAPH_SCHEMA_VERSION).
        exportData.schemaVersion = FANG_GRAPH_SCHEMA_VERSION;

        return exportData;
    }

    /**
     * The "no factions yet" placeholder, as markup.
     *
     * Needed in two places — when the manager opens with nothing in it, and when the last
     * faction is deleted while it is open — so it lives here rather than being written out
     * twice and drifting apart.
     *
     * @param {HTMLElement} [listElement] when given, the placeholder is rendered into it
     * @returns {string} the markup
     */
    _renderFactionsEmptyState(listElement = null) {
        const html = `
            <div class="fang-empty-state">
                <i class="fas fa-users-slash"></i>
                <p class="fang-empty-state__title">${this._localize("FANG.Dialogs.NoFactionsTitle", "No factions yet")}</p>
                <p class="fang-empty-state__hint">${this._localize("FANG.Dialogs.NoFactionsHint", "Create a faction, then assign characters to it via right-click → Edit.")}</p>
            </div>`;
        if (listElement) {
            listElement.classList.add("is-empty");
            listElement.innerHTML = html;
        }
        return html;
    }

    /**
     * Open an editor as a large panel INSIDE the FANG window, not as a separate Foundry
     * dialog window.
     *
     * Takes the exact same config shape as _openDialog ({ title, content, render, buttons,
     * default }), so a caller switches from a popup to this by changing one word. The
     * faction and location managers use it: "ein schönes Fenster in unserem Fenster,
     * statt tausende weitere Fenster".
     *
     * @param {object} config  same as _openDialog: { title, content, render, buttons, default }
     * @returns {Promise<any>} resolves with the pressed button's callback result (or null on close)
     */
    _openPanelEditor({ title, content, buttons = {}, default: defaultButton, render, editing = null } = {}) {
        const overlay = this.element?.querySelector("#fang-editor-overlay");
        if (!overlay) {
            // No overlay in the DOM (shouldn't happen) — fall back to the dialog so the
            // feature still works rather than silently doing nothing.
            return this._openDialog({ title, content, buttons, default: defaultButton, render });
        }

        const titleEl = overlay.querySelector("#fang-editor-title");
        const bodyEl = overlay.querySelector(".fang-editor-body");
        const footerEl = overlay.querySelector(".fang-editor-footer");
        const closeBtn = overlay.querySelector(".fang-editor-close");
        const backdrop = overlay.querySelector(".fang-editor-backdrop");

        return new Promise((resolve) => {
            let settled = false;
            const close = (result = null) => {
                if (settled) return;
                settled = true;
                if (editing) Hooks.callAll("fang.editorClosed", this, editing);
                overlay.classList.add("hidden");
                bodyEl.innerHTML = "";
                footerEl.innerHTML = "";
                document.removeEventListener("keydown", onKey, true);
                resolve(result);
            };
            const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); close(null); } };

            titleEl.textContent = title ?? "";
            bodyEl.innerHTML = content ?? "";

            // Footer buttons. A button with `side: "left"` (e.g. a destructive Delete) is
            // pushed to the far left, away from Save/Cancel — the conventional place for a
            // dangerous action so it is not next to the button you press all the time.
            footerEl.innerHTML = "";
            const leftGroup = document.createElement("div");
            leftGroup.className = "fang-editor-footer-left";
            const rightGroup = document.createElement("div");
            rightGroup.className = "fang-editor-footer-right";
            for (const [action, cfg] of Object.entries(buttons)) {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "btn fang-editor-btn"
                    + (action === defaultButton ? " primary" : "")
                    + (cfg.className ? ` ${cfg.className}` : "");
                const iconClass = /class=["']([^"']+)["']/.exec(cfg.icon || "")?.[1];
                btn.innerHTML = `${iconClass ? `<i class="${iconClass}"></i> ` : ""}${cfg.label ?? action}`;
                btn.addEventListener("click", async () => {
                    let result = action;
                    if (cfg.callback) result = await cfg.callback($(bodyEl));
                    close(result ?? action);
                });
                (cfg.side === "left" ? leftGroup : rightGroup).appendChild(btn);
            }
            footerEl.appendChild(leftGroup);
            footerEl.appendChild(rightGroup);

            closeBtn.onclick = () => close(null);
            backdrop.onclick = () => close(null);
            document.addEventListener("keydown", onKey, true);

            overlay.classList.remove("hidden");
            if (editing) Hooks.callAll("fang.editorOpened", this, editing);
            if (render) render($(bodyEl), { close });
        });
    }

    /**
     * Open a dialog on the modern application framework.
     *
     * FANG's dialogs were all built on `this._openDialog()` — the V1 framework, which warns on
     * every open ("removed in Version 16") and looks like the old Foundry. This takes the
     * shape those call sites already use and runs it on DialogV2, so the migration is one
     * change here instead of fourteen rewrites, and the dialogs pick up the current
     * styling on the way.
     *
     * Deliberately keeps the jQuery handle in `render` and `callback`: the dialog bodies
     * are full of `html.find(...)`, and porting all of that to plain DOM in the same step
     * would be a lot of churn for no behaviour change.
     *
     * @param {object} config
     * @param {string} config.title           window title
     * @param {string} config.content         dialog body HTML
     * @param {object} config.buttons         { key: { label, icon?, className?, callback? } }
     * @param {string} [config.default]       key of the button that gets focus/Enter
     * @param {Function} [config.render]      (jQueryHtml, dialog) => void, after the body renders
     * @param {Function} [config.close]       () => void, when the dialog closes
     * @param {string[]} [config.classes]     CSS classes for the window
     * @param {number} [config.width]         window width (V1 passed this flat; V2 wants position.width)
     * @param {object} [config.options]       any further DialogV2 options
     * @returns {Promise<any>} whatever the pressed button's callback returned, or null
     */
    async _openDialog({ title, content, buttons = {}, default: defaultButton, render, close, classes, width, options = {} } = {}) {
        const toIconClass = (icon) => {
            if (!icon) return undefined;
            // V1 took a full `<i class="...">` tag, V2 wants the class list.
            const match = /class=["']([^"']+)["']/.exec(icon);
            return match ? match[1] : icon;
        };

        const buttonList = Object.entries(buttons).map(([action, config]) => ({
            action,
            label: config.label ?? action,
            icon: toIconClass(config.icon),
            class: config.className,
            default: action === defaultButton,
            // V2 hands us (event, button, dialog); the old bodies expect the jQuery form.
            callback: config.callback
                ? async (event, button, dialog) => config.callback($(dialog.element))
                : undefined
        }));

        // A dialog with no buttons still needs a way out.
        if (!buttonList.length) {
            buttonList.push({ action: "close", label: game.i18n.localize("Close"), icon: "fas fa-xmark" });
        }

        // V1 dialogs were styled via classes: ["dialog", "fang-dialog"]. "dialog" is the V1
        // window class and would drag the old look back in; the FANG ones we keep.
        const windowClasses = (classes ?? []).filter(c => c !== "dialog");

        return foundry.applications.api.DialogV2.wait({
            window: { title },
            content,
            buttons: buttonList,
            classes: windowClasses.length ? windowClasses : undefined,
            position: width ? { width } : undefined,
            render: render ? (event, dialog) => render($(dialog.element), dialog) : undefined,
            close: close ? () => close() : undefined,
            rejectClose: false,   // closing via X resolves to null instead of throwing
            ...options
        });
    }

    /**
     * Take the merged result as our live graph.
     *
     * Called when a merge pulled in changes we did not have — our in-memory graph is
     * then behind what we just stored. Without this, a node someone else deleted would
     * still sit in our memory and the next save would re-add it as a "new" node (it is
     * absent from the fresh baseline), quietly resurrecting it.
     *
     * Cached image elements are carried over by id so the canvas does not flash.
     *
     * Positions are deliberately *not* taken from the merge unless someone actually moved
     * the node. The merge discards our physics drift on purpose (drift is not intent, and
     * must not overwrite other clients) — but that discarded drift is what is on screen
     * right now. Writing the stored position back would make every node jump to where it
     * used to be the moment we let go of a drag. So: a node whose position is unchanged
     * against the baseline keeps its live coordinates; only a position someone really
     * changed is adopted.
     *
     * @param {object} merged           the merge result we just stored
     * @param {object|null} baselineBefore  the baseline the merge ran against
     */
    _adoptMergedState(merged, baselineBefore = null) {
        const live = new Map();
        for (const node of this.graphData?.nodes ?? []) {
            if (node?.id) live.set(node.id, node);
        }
        const baseById = new Map();
        for (const node of baselineBefore?.nodes ?? []) {
            if (node?.id) baseById.set(node.id, node);
        }

        this.graphData = foundry.utils.duplicate(merged);
        for (const node of this.graphData.nodes) {
            const liveNode = live.get(node.id);
            if (!liveNode) continue;              // new to us — take it as merged, images load on init
            node.imgElement = liveNode.imgElement;

            const base = baseById.get(node.id);
            const movedByOther = base && (!valuesEqual(base.x, node.x) || !valuesEqual(base.y, node.y));
            if (!movedByOther) {
                node.x = liveNode.x;
                node.y = liveNode.y;
                node.vx = liveNode.vx;
                node.vy = liveNode.vy;
            }
        }
        this._repairGraphData();

        // Links now hold plain ids again; d3 needs to re-resolve them to node objects.
        if (this.rendered) {
            this.initSimulation();
            this.simulation?.alpha(0.05).restart();
            this._rebuildSearchMatches();
        }
    }

    /**
     * Is this stored state new enough to merge against?
     * A pre-v2 state has no link ids — merging against it would drop every link, because
     * the merge matches by id and would see them all as missing. Such a state must be
     * migrated by a plain overwrite first (the behaviour we had before merging existed).
     */
    _isMergeableState(data) {
        return !!data && Number(data.schemaVersion ?? 1) >= FANG_GRAPH_SCHEMA_VERSION;
    }

    /**
     * Remember the state we started from. Every later save merges against this to work
     * out which fields *we* touched, as opposed to someone else in the meantime.
     */
    _setBaseline(data) {
        this._baseline = data ? foundry.utils.duplicate(data) : { nodes: [], links: [], factions: [] };
        this._draggedNodeIds = new Set();
    }

    /**
     * Do we hold changes that were never written? Cheap guard so the common case
     * (someone else saved, we have nothing pending) stays a plain reload.
     */
    _hasUnsavedLocalChanges() {
        if (!this._baseline) return false;
        try {
            return !valuesEqual(this._baseline, this._buildExportData());
        } catch (err) {
            console.warn("FANG | Could not compare local state against baseline.", err);
            return false;
        }
    }

    /**
     * A player relayed an edit to us (GM). Merge their change into our state rather than
     * adopting their graph wholesale — they may have loaded before our latest changes,
     * and we must not resurrect what we deleted since.
     *
     * @param {object} payload  { newGraphData, baseline, draggedNodeIds, authorName }
     */
    /**
     * Take over an edit a player relayed to us, because they cannot write the flag themselves.
     *
     * Our own baseline deliberately stays where it is. It describes what the SERVER holds, and
     * the save that follows this call needs it that way: it merges baseline / ours / server, and
     * the player's addition only counts as OUR pending change while the baseline still lacks it.
     * Moving the baseline forward to the merged result made the very next merge read that node
     * as "the server deleted it" -- so a placeholder a player added in edit mode was neither
     * broadcast nor written, it just quietly vanished. See scenario 14 in the merge tests.
     */
    async applyRemoteGraphEdit(payload = {}) {
        const theirState = payload.newGraphData;
        if (!theirState) return;

        // Without a usable baseline we cannot tell what they changed — fall back to the
        // old behaviour rather than guessing. Happens when a player still runs an older
        // module version (no baseline, or a pre-v2 schema without link ids).
        if (!this._isMergeableState(payload.baseline) || !this._isMergeableState(theirState)) {
            console.warn("FANG | Player edit without a mergeable baseline, applying as-is.");
            this.graphData = theirState;
            this._repairGraphData();
            return;
        }

        try {
            const mine = this._buildExportData();
            const { merged, conflicts } = mergeGraphData(payload.baseline, theirState, mine, {
                // Their perspective: nodes they dragged win over our simulation drift.
                draggedNodeIds: new Set(payload.draggedNodeIds ?? [])
            });
            this.graphData = merged;
            this._repairGraphData();
            if (conflicts.length) {
                console.log(`FANG | Merged edit from ${payload.authorName ?? "player"} with ${conflicts.length} conflict(s).`, conflicts);
            }
        } catch (err) {
            console.error("FANG | Could not merge player edit, applying as-is.", err);
            this.graphData = theirState;
            this._repairGraphData();
        }
    }

    /**
     * Someone else saved. Pull their state, but keep whatever we changed locally instead
     * of silently dropping it — which is what a plain reload used to do.
     */
    async refreshFromServer() {
        if (!this._hasUnsavedLocalChanges()) {
            await this.loadData();
            return;
        }

        const myBaseline = foundry.utils.duplicate(this._baseline);
        const myState = this._buildExportData();
        const myDragged = new Set(this._draggedNodeIds ?? []);

        await this.loadData();   // server state, migrated, new baseline

        try {
            const server = this._buildExportData();
            const { merged, conflicts } = mergeGraphData(myBaseline, myState, server, { draggedNodeIds: myDragged });
            this.graphData = merged;
            this._repairGraphData();
            this._setBaseline(this._buildExportData());
            this._draggedNodeIds = myDragged;   // still ours until we save them
            this._reportMergeConflicts(conflicts);
        } catch (err) {
            // A broken merge must never leave a broken graph on screen — the freshly
            // loaded server state is already in place, so just keep that.
            console.error("FANG | Merge on refresh failed, keeping server state.", err);
        }
    }

    /**
     * saveData is called from ~26 places, sometimes in quick succession. Without a queue
     * two of our own saves could interleave between read-merge-write and lose a field.
     * Serialize them; each save merges against whatever the previous one just wrote.
     */
    async saveData(triggerSync = true) {
        const run = () => this._saveDataNow(triggerSync);
        this._saveChain = (this._saveChain ?? Promise.resolve()).then(run, run);
        return this._saveChain;
    }

    async _saveDataNow(triggerSync = true) {
        const entry = await this.getJournalEntry();
        this._repairGraphData();

        let exportData = this._buildExportData();

        if (entry && entry.isOwner) {
            // Three-way merge against the state as it is *right now*, not as it was when
            // we loaded. Someone else may have saved in the meantime.
            // Both our baseline and the stored state must already speak schema v2 —
            // against an older state we simply write ours, which migrates it.
            const server = entry.getFlag("fang", "graphData");
            // An instance that never loaded has no baseline. The code below would then skip the
            // merge and write our graph over the stored one, and a fresh instance holds an empty
            // graph: the stored one would simply be gone. The player relay loads before it
            // applies anything, so this should be unreachable. If something new gets here
            // without loading, refuse loudly instead of overwriting silently. One lost edit
            // that someone can repeat beats a whole graph nobody can get back.
            if (this._baseline === undefined && server) {
                console.error("FANG | Refusing to save: this instance never loaded the graph, so it would overwrite the stored one unmerged.");
                if (game.user.isGM) {
                    ui.notifications.error(this._localize("FANG.Messages.SaveRefusedUnloaded", "FANG did not save: this window never loaded the graph. Reopen FANG and try again."));
                }
                return;
            }
            const baselineBefore = this._baseline;
            let mergeChangedUs = false;
            let strategyResult = null;
            if (this._isMergeableState(this._baseline) && this._isMergeableState(server)) {
                const draggedNodeIds = this._draggedNodeIds ?? new Set();
                // An extension may replace how the stored state is brought together. The
                // default is the three-way merge; whatever it returns has to look the same.
                strategyResult = this._saveStrategy?.merge
                    ? await this._saveStrategy.merge(this, { baseline: this._baseline, mine: exportData, server, draggedNodeIds })
                    : null;
                const { merged, conflicts } = strategyResult
                    ? { merged: strategyResult.state, conflicts: strategyResult.conflicts ?? [] }
                    : mergeGraphData(this._baseline, exportData, server, { draggedNodeIds });
                merged.schemaVersion = FANG_GRAPH_SCHEMA_VERSION;
                // Did the merge pull in anything we did not have? Then our live graph is
                // now out of date and must follow, or the next save would "resurrect"
                // what someone else deleted and undo what they added.
                // Positions are excluded on purpose: the merge always drops our physics
                // drift, so comparing them would report a change on literally every save
                // and rebuild the simulation each time we let go of a node.
                mergeChangedUs = !structurallyEqual(merged, exportData);
                exportData = merged;
                if (this._saveStrategy?.reportConflicts) this._saveStrategy.reportConflicts(this, conflicts);
                else this._reportMergeConflicts(conflicts);
            } else if (server) {
                console.log("FANG | Stored graph predates the merge schema — migrating it with this save.");
            }

            await entry.setFlag("fang", "graphData", exportData);
            // What we just wrote is the new common ground for our next save.
            this._setBaseline(exportData);
            if (strategyResult && this._saveStrategy?.afterWrite) await this._saveStrategy.afterWrite(this, strategyResult);
            Hooks.callAll("fang.saved", this, { data: exportData });

            if (mergeChangedUs) this._adoptMergedState(exportData, baselineBefore);

            // If GM is saving, optionally force all players to sync to this new baseline
            if (triggerSync && game.user.isGM) {
                game.socket.emit("module.fang", { action: "refreshGraph" });
            }
        } else {
            // Player Collaborative Edit Relay.
            // Players cannot write the flag, so the GM applies it for them. We send our
            // baseline along so the GM can tell which fields *we* actually changed
            // instead of blindly taking our whole graph.
            const allowPlayerEdit = game.settings.get("fang", "allowPlayerEditing");
            if (allowPlayerEdit) {
                const isGMOnline = game.users.some(u => u.isGM && u.active);
                if (isGMOnline) {
                    // An extension may carry the change to the GM in its own shape.
                    const sent = this._relayStrategy?.send
                        ? await this._relayStrategy.send(this, { baseline: this._baseline, exportData, draggedNodeIds: this._draggedNodeIds ?? new Set() })
                        : false;
                    if (!sent) {
                        console.log("FANG | Sending edit request to GM via socket.");
                        game.socket.emit("module.fang", {
                            action: "playerEditGraph",
                            payload: {
                                newGraphData: exportData,
                                baseline: this._baseline ?? null,
                                draggedNodeIds: Array.from(this._draggedNodeIds ?? []),
                                authorName: game.user.name
                            }
                        });
                    }
                    // Our request is on its way; treat it as our new starting point so a
                    // follow-up save does not re-send the same diff.
                    this._setBaseline(exportData);
                } else if (!(this._relayStrategy?.queue && await this._relayStrategy.queue(this, exportData))) {
                    ui.notifications.warn(game.i18n.localize("FANG.Messages.WarnNoGMOnline"));
                }
            } else {
                ui.notifications.warn(game.i18n.localize("FANG.Messages.SaveNoPermission"));
            }
        }
    }

    /**
     * Tell the user when their change collided with someone else's. One notification per
     * save, summarized — never a dialog. A merge conflict prompt would be overkill at a
     * roleplaying table; knowing that it happened is enough to have a quick word.
     */
    /**
     * The name a conflict notice may show this user, or null to leave the element out. The
     * merge names things by their real name; a player must not read a hidden character's,
     * a hidden faction's or an unknown place's name in a notice.
     */
    _conflictNameForUser(conflict, user = game.user) {
        if (user?.isGM) return conflict.name;
        const kind = String(conflict.type || "").split(".")[0];
        const id = conflict.id;
        if (kind === "node") {
            const node = this.graphData?.nodes?.find(n => n.id === id);
            return node && this._canUserSeeNode(node, user) ? this._getSafeNodeName(node, user) : null;
        }
        if (kind === "link") {
            const link = this.graphData?.links?.find(l => l.id === id);
            if (!link || !this._canUserSeeLink(link, user)) return null;
            return `${this._getSafeNodeName(this._resolveNodeReference(link.source), user)} / ${this._getSafeNodeName(this._resolveNodeReference(link.target), user)}`;
        }
        if (kind === "faction") {
            const faction = (this.graphData?.factions || []).find(f => f.id === id);
            return faction && this._isFactionVisibleToUser(this._normalizeFaction(faction), user) ? faction.name : null;
        }
        if (kind === "zone") {
            const zone = (this.graphData?.zones || []).find(z => z.id === id);
            return zone && this._zonesKnownTo(user).has(zone.id) ? this._zoneName(zone, user) : null;
        }
        return null;
    }

    _reportMergeConflicts(conflicts) {
        if (!conflicts?.length) return;

        const named = conflicts.map(c => ({ ...c, name: this._conflictNameForUser(c) })).filter(c => c.name);
        const deleted = named.filter(c => c.type.endsWith(".deleted"));
        const edited = named.filter(c => !c.type.endsWith(".deleted"));

        if (deleted.length) {
            const names = [...new Set(deleted.map(c => c.name))].join(", ");
            ui.notifications.warn(
                this._localize("FANG.Merge.DeletedElsewhere", "{names} was deleted by someone else — your change to it was dropped.")
                    .replace("{names}", names)
            );
        }
        if (edited.length) {
            const names = [...new Set(edited.map(c => c.name))].join(", ");
            ui.notifications.info(
                this._localize("FANG.Merge.ConflictResolved", "{names} was also being edited — your version was kept.")
                    .replace("{names}", names)
            );
        }
        console.log("FANG | Merge conflicts resolved:", conflicts);
    }

    // --- BACKGROUND LOGIC ---

    /**
     * Updates the visibility of background sub-sections based on selected mode.
     */
    _updateBackgroundUI() {
        if (!this.element) return;
        const mode = game.settings.get("fang", "canvasBackgroundMode");

        const sections = {
            palette: this.element.querySelector("#bgPaletteSection"),
            image: this.element.querySelector("#bgImageSection"),
            preset: this.element.querySelector("#bgPresetSection")
        };

        Object.keys(sections).forEach(k => {
            if (sections[k]) sections[k].classList.toggle("hidden", k !== mode);
        });

        // Highlight active color patch if in palette mode
        if (mode === "palette") {
            const currentColor = game.settings.get("fang", "canvasBackgroundColor");
            const patches = this.element.querySelectorAll(".color-patch");
            patches.forEach(p => p.classList.toggle("active", p.dataset.color === currentColor));
        }
    }

    /**
     * Applies the background style to the #fang-bg-layer element.
     */
    _applyBackground() {
        if (!this.element) return;
        const layer = this.element.querySelector("#fang-bg-layer");
        if (!layer) return;

        const mode = game.settings.get("fang", "canvasBackgroundMode");

        // --- Startup Stabilization ---
        // If this is the very first apply (or within the first 500ms of render),
        // we skip the transition to prevent the jarring zoom/blur effect.
        const isStartup = !this._bgInitialized;
        if (isStartup) {
            layer.classList.add("no-transition");
            this._bgInitialized = true;
            setTimeout(() => {
                if (layer) layer.classList.remove("no-transition");
            }, 500);
        }

        // Reset
        layer.style.backgroundColor = "";
        layer.style.backgroundImage = "";
        layer.style.filter = "";
        layer.style.transform = "";
        layer.style.opacity = "";
        // Keep no-transition if it was just added above
        const hasNoTrans = layer.classList.contains("no-transition");
        layer.className = hasNoTrans ? "no-transition" : "";

        if (mode === "palette") {
            const color = game.settings.get("fang", "canvasBackgroundColor");
            layer.style.backgroundColor = color;
        } else if (mode === "image" && game.modules.get("fang")?.api?.extension?.hasFeature?.("backgroundImage")) {
            Hooks.callAll("fang.applyBackground", this, { layer, mode });
        } else if (mode === "image") {
            const path = game.settings.get("fang", "canvasBackgroundImage");
            const blur = game.settings.get("fang", "canvasBackgroundBlur");
            const opacity = game.settings.get("fang", "canvasBackgroundOpacity");

            const applyImageStyles = () => {
                if (path) {
                    layer.style.backgroundImage = `url("${path}")`;
                    layer.style.backgroundSize = "cover";
                    layer.style.backgroundPosition = "center";
                    layer.style.backgroundRepeat = "no-repeat";
                    // Constant scale: no visible zoom when blur changes; also hides blur edge artifacts.
                    layer.style.transform = "scale(1.08)";
                }
                layer.style.filter = blur > 0 ? `blur(${blur}px)` : "";
                layer.style.opacity = `${opacity}`;
            };

            if (!path) {
                applyImageStyles();
                return;
            }

            const isLoaded = this._bgImageLoaded.get(path) === true;
            if (isLoaded) {
                applyImageStyles();
                return;
            }

            // Avoid a "sharp first, blurred later" flash while the image decodes:
            // keep the layer hidden until the image is ready, then apply blur immediately.
            layer.classList.add("no-transition");
            layer.style.opacity = "0";
            layer.style.backgroundImage = `url("${path}")`;
            layer.style.backgroundSize = "cover";
            layer.style.backgroundPosition = "center";
            layer.style.backgroundRepeat = "no-repeat";
            layer.style.transform = "scale(1.08)";
            layer.style.filter = blur > 0 ? `blur(${blur}px)` : "";

            const img = new Image();
            img.onload = () => {
                this._bgImageLoaded.set(path, true);
                applyImageStyles();
                // Let the browser commit filter/paint first, then show.
                requestAnimationFrame(() => {
                    layer.style.opacity = `${opacity}`;
                    setTimeout(() => layer.classList.remove("no-transition"), 60);
                });
            };
            img.onerror = () => {
                this._bgImageLoaded.set(path, false);
                // Fallback: show whatever we can.
                applyImageStyles();
                setTimeout(() => layer.classList.remove("no-transition"), 60);
            };
            img.src = path;
        } else if (mode === "preset") {
            const preset = game.settings.get("fang", "canvasBackgroundPreset");
            layer.classList.add(`fang-bg-preset-${preset}`);
        } else {
            // Default: no styles applied (shows the CSS-defined default parchment)
        }
    }

    // --- UI Interactivity ---

    _normalizeSearchText(value) {
        return String(value ?? "")
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "");
    }

    _getNodeActor(node) {
        if (!node) return null;
        if (node.actorId) return game.actors.get(node.actorId) || null;
        return game.actors.get(node.id) || null;
    }

    _getNodeImageSource(node) {
        const actor = this._getNodeActor(node);
        const normalizedNodeImg = normalizeLegacyPlaceholderImagePath(node?.img);
        if (node?.isPlaceholder) {
            return normalizedNodeImg || FANG_DEFAULT_PLACEHOLDER_IMG;
        }
        // The actor first, the stored copy second. The other way round froze the picture at
        // the moment the node was added, so changing a portrait never reached the graph.
        // node.img still matters: a player who may not see the actor does not have it in
        // their collection at all, and nobody has it once the actor is deleted.
        // Token or portrait: the node's own choice, else the world's. An actor without a
        // portrait of its own shows its token either way.
        const token = actor?.prototypeToken?.texture?.src || null;
        const portrait = actor?.img && !/mystery-man\.svg$/.test(actor.img) ? actor.img : null;
        const prefer = node?.imageSource === "portrait" || node?.imageSource === "token"
            ? node.imageSource
            : (game.settings?.get?.("fang", "nodeImageSource") === "portrait" ? "portrait" : "token");
        const first = prefer === "portrait" ? (portrait || token) : (token || portrait);
        return first || actor?.img || normalizedNodeImg || "icons/svg/mystery-man.svg";
    }

    /** Size and visible square of a picture, or null while it is still being looked at. */
    _imageInfo(src) {
        if (!src) return null;
        const known = FANG_IMAGE_INFO.get(src);
        if (known && known !== "loading") return known;
        if (!known) this._analyzeImage(src);
        return null;
    }

    /**
     * Find the square around the visible part of a picture: its non-transparent pixels, read
     * from a small copy. A picture without a transparent border is left whole, and so is one
     * from another server, which the browser does not let anyone read.
     */
    _analyzeImage(src, image = null) {
        if (!src) return;
        const known = FANG_IMAGE_INFO.get(src);
        if (known && known !== "loading") return;
        FANG_IMAGE_INFO.set(src, "loading");
        const done = (img) => {
            const w = img.naturalWidth, h = img.naturalHeight;
            if (!w || !h) { FANG_IMAGE_INFO.delete(src); return; }
            let trim = { x: 50, y: 50, zoom: 1 };
            try {
                const scale = 96 / Math.max(w, h);
                const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
                const canvas = document.createElement("canvas");
                canvas.width = cw;
                canvas.height = ch;
                const ctx = canvas.getContext("2d", { willReadFrequently: true });
                ctx.drawImage(img, 0, 0, cw, ch);
                const data = ctx.getImageData(0, 0, cw, ch).data;
                let minX = cw, minY = ch, maxX = -1, maxY = -1;
                for (let y = 0; y < ch; y++) {
                    for (let x = 0; x < cw; x++) {
                        if (data[(y * cw + x) * 4 + 3] <= 24) continue;
                        if (x < minX) minX = x;
                        if (x > maxX) maxX = x;
                        if (y < minY) minY = y;
                        if (y > maxY) maxY = y;
                    }
                }
                if (maxX >= 0) {
                    const bx = minX / scale, by = minY / scale;
                    const bw = (maxX - minX + 1) / scale, bh = (maxY - minY + 1) / scale;
                    const m = Math.min(w, h);
                    // A hair of air around the motif, so nothing touches the edge of the circle.
                    const side = Math.min(m, Math.max(bw, bh) * 1.04);
                    if (side < m * 0.92) {
                        const at = (centre, full) => (full - side > 0.5 ? Math.min(100, Math.max(0, (centre - side / 2) / (full - side) * 100)) : 50);
                        trim = { x: at(bx + bw / 2, w), y: at(by + bh / 2, h), zoom: m / side };
                        // The same cut as a centre, the way a node's cut is kept.
                        trim = { x: (bx + bw / 2) / w * 100, y: (by + bh / 2) / h * 100, zoom: m / side, v: 2 };
                    }
                }
            } catch (_err) {
                // Another server's picture cannot be read: it is shown whole.
            }
            FANG_IMAGE_INFO.set(src, { w, h, trim });
            if (this.rendered) this.ticked?.();
        };
        if (image?.complete && image.naturalWidth) { done(image); return; }
        const probe = image ?? new Image();
        probe.addEventListener("load", () => done(probe), { once: true });
        probe.addEventListener("error", () => FANG_IMAGE_INFO.delete(src), { once: true });
        if (!image) probe.src = src;
    }

    /**
     * The part of a node's picture to show, as { x, y, zoom } like a place's cut, or null for
     * the whole picture. A cut set by hand wins, as long as it was set on this very picture;
     * otherwise the transparent border is cut away, with the token ring's own size as the
     * answer until the picture has been looked at.
     */
    _nodeImageView(node, src) {
        if (!src) return null;
        const manual = node?.imgView;
        if (manual && manual.src === src) return { ...this._normalizeImageView(manual), v: manual.v === 2 ? 2 : undefined };
        if (!fangNodeImageOptions.autoCrop) return null;
        const info = this._imageInfo(src);
        if (info) return info.trim.zoom > 1.001 ? info.trim : null;
        const actor = this._getNodeActor(node);
        const ring = actor?.prototypeToken?.ring;
        if (ring?.enabled && src === actor?.prototypeToken?.texture?.src) {
            // Foundry's advice for ring tokens: the subject fills the middle two thirds.
            return { x: 50, y: 50, zoom: Math.min(4, Math.max(1, (Number(ring.subject?.scale) || 1) / 0.66)), v: 2 };
        }
        return null;
    }

    /**
     * FANG's own ring around a node's picture, like Foundry's token ring: a cut-away ring
     * token keeps its frame, and a plain portrait gets one. The world switches it on or off,
     * a character may choose otherwise and carry a colour of its own. Null for no ring.
     */
    _nodeRing(node) {
        const on = node?.ring === "on" ? true : (node?.ring === "off" ? false : fangNodeImageOptions.ring);
        if (!on) return null;
        return {
            width: Math.max(1, Number(fangNodeImageOptions.ringWidth) || 3),
            color: node?.ringColor || fangNodeImageOptions.ringColor || "#7a7a7a"
        };
    }

    /**
     * What lies under a node's picture: it shows only where the picture is transparent, such
     * as around a cut-out figure, so a portrait with a background of its own looks as before.
     * A character's own choice ("none" or a colour) wins over the world's. Returns the colour
     * at the middle and at the edge, or null for nothing.
     */
    _nodeBackground(node) {
        const own = node?.bg;
        if (own === "none") return null;
        if (typeof own === "string" && /^#[0-9a-f]{6}$/i.test(own)) return { inner: own, outer: own };
        const mode = fangNodeImageOptions.background;
        if (mode === "none") return null;
        if (mode === "white") return { inner: "#ffffff", outer: "#ffffff" };
        if (mode === "color") {
            const colour = fangNodeImageOptions.backgroundColor || "#fbf8f1";
            return { inner: colour, outer: colour };
        }
        if (mode === "faction") {
            const faction = node?.factionId ? (this.graphData?.factions ?? []).find(f => f.id === node.factionId) : null;
            if (faction && this._isFactionVisibleToCurrentUser(faction)) {
                const inner = fangTint(faction.color, 0.88), outer = fangTint(faction.color, 0.72);
                if (inner && outer) return { inner, outer };
            }
        }
        // The light gradient: nearly white in the middle, warm towards the rim, so the circle
        // reads as slightly curved. On the dark theme the same idea in the dark.
        return fangNodeImageOptions.dark ? { inner: "#2b3845", outer: "#121a22" } : { inner: "#fbf8f1", outer: "#e8dfcc" };
    }

    /** The same ground as a CSS value for an <img>: a gradient, a colour, or "". */
    _nodeBackgroundCss(node) {
        const bg = this._nodeBackground(node);
        if (!bg) return "";
        return bg.inner === bg.outer ? bg.inner : `radial-gradient(circle at 38% 35%, ${bg.inner}, ${bg.outer})`;
    }

    /** The square of the picture a view shows, in the picture's own pixels. */
    _imageSourceRect(view, w, h) {
        const side = Math.min(w, h) / Math.max(1, view.zoom || 1);
        // A node's cut (v 2) names the centre of the circle, in percent of the picture, and
        // may reach past its edge: a tall portrait can then still be moved sideways, and
        // where the picture ends, the ground shows. Older cuts, and the places' cuts, keep
        // the circle inside the picture.
        if (view.v === 2) {
            return { sx: w * (view.x ?? 50) / 100 - side / 2, sy: h * (view.y ?? 50) / 100 - side / 2, side };
        }
        return { sx: (w - side) * (view.x ?? 50) / 100, sy: (h - side) * (view.y ?? 50) / 100, side };
    }

    /**
     * The same cut for an <img>: an `inset(...)` for CSS object-view-box, or "" while the
     * picture's size is not known yet or nothing needs cutting.
     */
    nodeImageInset(node, src = this._getNodeImageSource(node)) {
        const view = this._nodeImageView(node, src);
        const info = view ? this._imageInfo(src) : null;
        if (!view || !info) return "";
        const { sx, sy, side } = this._imageSourceRect(view, info.w, info.h);
        const pct = (v, full) => (v / full * 100).toFixed(2); // may be negative: the cut can reach past the edge
        return `inset(${pct(sy, info.h)}% ${pct(info.w - sx - side, info.w)}% ${pct(info.h - sy - side, info.h)}% ${pct(sx, info.w)}%)`;
    }

    /** The style an <img> of a node needs to show the same part as the graph. */
    nodeImageStyle(node, src) {
        const inset = this.nodeImageInset(node, src);
        const ground = this._nodeBackgroundCss(node);
        return `${inset ? `object-fit: cover; object-view-box: ${inset};` : ""}${ground ? `background: ${ground};` : ""}`;
    }

    /** Load a node's picture afresh: a new source, or a new cut that needs its size. */
    _reloadNodeImage(node) {
        const src = this._getNodeImageSource(node);
        const img = new Image();
        img._fangSrc = src;
        img.onload = () => { this._analyzeImage(src, img); if (this.rendered) this.ticked?.(); };
        img.src = src;
        for (const n of [node, ...(this.simulation?.nodes() ?? []).filter(n => n.id === node.id && n !== node)]) n.imgElement = img;
    }

    _reloadAllNodeImages() {
        for (const node of this.graphData?.nodes ?? []) this._reloadNodeImage(node);
        if (this.rendered) this.ticked?.();
    }

    /**
     * An actor changed. Three fields matter here - its own picture, its token's picture and
     * its name. Everything else an actor does fires this hook too (hit points, items, effects),
     * and none of that may cost a graph save.
     */
    async _onActorUpdated(actor, changes = {}) {
        if (!actor) return;
        const bildGeaendert = ("img" in changes) || changes.prototypeToken?.texture?.src !== undefined;
        const nameGeaendert = typeof changes.name === "string";
        if (!bildGeaendert && !nameGeaendert) return;

        const nodes = (this.graphData?.nodes || []).filter(node => node && !node.isPlaceholder
            && (node.actorId === actor.id || node.id === actor.id));
        if (!nodes.length) return;

        let zuSpeichern = false;
        for (const node of nodes) {
            // The drawn image is cached on the node. Without dropping it the canvas keeps
            // painting the old portrait until the window is reopened.
            if (bildGeaendert) node.imgElement = null;
            if (!game.user?.isGM) continue;

            if (bildGeaendert) {
                const neuesBild = actor.prototypeToken?.texture?.src || actor.img || null;
                if (node.img !== neuesBild) { node.img = neuesBild; zuSpeichern = true; }
            }

            if (nameGeaendert) {
                // A node whose name still equals originalName was never renamed by hand, so it
                // follows the actor. A renamed one keeps its name - only originalName moves,
                // so the GM still sees who is really behind it.
                const nieUmbenannt = !node.originalName || node.name === node.originalName;
                if (nieUmbenannt && node.name !== actor.name) { node.name = actor.name; zuSpeichern = true; }
                if (node.originalName !== actor.name) { node.originalName = actor.name; zuSpeichern = true; }
            }
        }

        if (zuSpeichern) await this.saveData();
        if (this.rendered) this.ticked();
    }

    _buildPlaceholderNode({
        name,
        role = null,
        factionId = null,
        img = FANG_DEFAULT_PLACEHOLDER_IMG,
        placeholderType = "custom",
        x,
        y
    }) {
        return {
            id: `ph-${foundry.utils.randomID()}`,
            actorId: null,
            isPlaceholder: true,
            placeholderType,
            img,
            name,
            originalName: name,
            role,
            factionId,
            factionIds: factionId ? [factionId] : [],
            x,
            y,
            hidden: game.settings.get("fang", "defaultHiddenMode"),
            displayName: "",
            playerNotes: "",
            showHiddenQuestsToPlayers: true,
            conditions: [],
            playerLorePageId: null,
            journalUuid: null,
            questUuids: []
        };
    }

    async _onAddPlaceholder() {
        if (!this._canEditGraph()) return;

        const factions = this.graphData.factions || [];
        const factionOptions = [`<option value="">-- None --</option>`]
            .concat(factions.map(f => `<option value="${f.id}">${f.name}</option>`))
            .join("");
        const defaultName = game.i18n.localize("FANG.Placeholder.DefaultName") || "Unknown Contact";
        const isGM = game.user.isGM;

        this._openPanelEditor({
            title: game.i18n.localize("FANG.Placeholder.CreateTitle") || "Create Placeholder NPC",
            content: `
                <div class="form-group">
                    <label>${game.i18n.localize("FANG.Placeholder.Name") || "Display Name"}:</label>
                    <div class="form-fields">
                        <input type="text" id="fang-placeholder-name" value="${defaultName}" style="width: 100%;">
                    </div>
                </div>
                ${isGM ? `<div class="form-group">
                    <label>${game.i18n.localize("FANG.Dialogs.RoleInput") || "Role"}:</label>
                    <div class="form-fields">
                        <input type="text" id="fang-placeholder-role" value="" style="width: 100%;">
                    </div>
                </div>
                <div class="form-group">
                    <label>${game.i18n.localize("FANG.Dialogs.FactionInput") || "Faction"}:</label>
                    <div class="form-fields">
                        <select id="fang-placeholder-faction" style="width: 100%;">${factionOptions}</select>
                    </div>
                </div>` : `<p class="hint">${game.i18n.localize("FANG.Placeholder.PlayerCreateHint") || "Creates a visible placeholder contact. A GM can add role, faction, and secret details later."}</p>`}
            `,
            buttons: {
                create: {
                    icon: '<i class="fas fa-user-secret"></i>',
                    label: game.i18n.localize("FANG.Placeholder.CreateBtn") || "Create",
                    callback: async (html) => {
                        const name = html.find("#fang-placeholder-name").val().trim() || (game.i18n.localize("FANG.Placeholder.DefaultName") || "Unknown Contact");
                        const roleVal = isGM ? html.find("#fang-placeholder-role").val().trim() : "";
                        const role = roleVal || null;
                        const factionIdVal = isGM ? html.find("#fang-placeholder-faction").val() : "";
                        const factionId = factionIdVal || null;

                        const x = this.transform ? this.transform.invertX(this.width / 2) : (this.width / 2);
                        const y = this.transform ? this.transform.invertY(this.height / 2) : (this.height / 2);
                        const node = this._buildPlaceholderNode({
                            name,
                            role,
                            factionId,
                            img: FANG_DEFAULT_PLACEHOLDER_IMG,
                            placeholderType: "default",
                            x: x + (Math.random() - 0.5) * 20,
                            y: y + (Math.random() - 0.5) * 20
                        });
                        if (!isGM) {
                            node.hidden = false;
                            node.displayName = "";
                            node.playerNotes = "";
                            node.conditions = [];
                        }

                        this.graphData.nodes.push(node);
                        this._rememberDropPosition(node);
                        this.initSimulation();
                        this.simulation.alpha(0.5).restart();
                        this._rebuildSearchMatches();
                        await this.saveData();
                        await this._recordNodeAppearedHistory(node);
                    }
                },
                cancel: { icon: '<i class="fas fa-times"></i>', label: game.i18n.localize("FANG.Dialogs.BtnCancel") || "Cancel" }
            },
            default: "create",
            classes: ["dialog", "fang-dialog"], width: 420
        });
    }

    async _applyActorToPlaceholder(node, actor, { keepName = false, keepRole = true, keepAlias = true } = {}) {
        node.actorId = actor.id;
        node.isPlaceholder = false;
        node.placeholderType = null;
        node.originalName = actor.name;
        node.img = actor.prototypeToken?.texture?.src || actor.img || node.img;
        // Force token portrait refresh; otherwise cached placeholder image can survive replacement.
        node.imgElement = null;
        if (!keepName) {
            node.name = actor.name;
            if (!keepAlias) node.displayName = "";
        }
        if (!keepRole) {
            node.role = null;
            this._setNodeFactionIds(node, []);
        }
        this.initSimulation();
        this.simulation.alpha(0.25).restart();
        this._rebuildSearchMatches();
        await this.saveData();
    }

    async _onReplacePlaceholder(node) {
        if (!game.user.isGM) return;
        if (!node?.isPlaceholder) return;
        if (!this._canEditGraph()) return;

        const usedActorIds = new Set(this.graphData.nodes.filter(n => n.id !== node.id).map(n => n.actorId || n.id));
        const actorOptions = game.actors.contents
            .filter(a => !usedActorIds.has(a.id))
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(a => `<option value="${a.id}">${a.name}</option>`)
            .join("");

        if (!actorOptions) {
            ui.notifications.warn(game.i18n.localize("FANG.Placeholder.NoActorAvailable") || "No actor available for replacement.");
            return;
        }

        this._openPanelEditor({
            title: game.i18n.localize("FANG.Placeholder.ReplaceTitle") || "Replace Placeholder",
            content: `
                <p>${(game.i18n.localize("FANG.Placeholder.ReplaceHint") || "Select an actor to replace <strong>{name}</strong>.").replace("{name}", node.name)}</p>
                <div class="form-group">
                    <label>${game.i18n.localize("FANG.Placeholder.SelectActor") || "Actor"}:</label>
                    <div class="form-fields">
                        <select id="fang-replace-placeholder-actor" style="width: 100%;">${actorOptions}</select>
                    </div>
                </div>
                <div class="form-group">
                    <label style="display:flex;align-items:center;gap:8px;">
                        <input type="checkbox" id="fang-replace-keep-name" checked style="width:auto;margin:0;">
                        <span>${game.i18n.localize("FANG.Placeholder.KeepAlias") || "Keep current display name"}</span>
                    </label>
                </div>
                <div class="form-group">
                    <label style="display:flex;align-items:center;gap:8px;">
                        <input type="checkbox" id="fang-replace-keep-role" checked style="width:auto;margin:0;">
                        <span>${game.i18n.localize("FANG.Placeholder.KeepRoleFaction") || "Keep role and faction"}</span>
                    </label>
                </div>
            `,
            buttons: {
                replace: {
                    icon: '<i class="fas fa-random"></i>',
                    label: game.i18n.localize("FANG.Placeholder.ReplaceBtn") || "Replace",
                    callback: async (html) => {
                        const actorId = html.find("#fang-replace-placeholder-actor").val();
                        const actor = game.actors.get(actorId);
                        if (!actor) return;

                        const keepName = html.find("#fang-replace-keep-name").is(":checked");
                        const keepRole = html.find("#fang-replace-keep-role").is(":checked");
                        await this._applyActorToPlaceholder(node, actor, { keepName, keepRole, keepAlias: true });
                    }
                },
                cancel: { icon: '<i class="fas fa-times"></i>', label: game.i18n.localize("FANG.Dialogs.BtnCancel") || "Cancel" }
            },
            default: "replace",
            classes: ["dialog", "fang-dialog"], width: 440
        });
    }

    _setSearchUiVisible(visible, { focus = false } = {}) {
        this._searchUiVisible = !!visible;
        const panel = this.element?.querySelector("#fang-search-floating");
        if (panel) panel.classList.toggle("hidden", !this._searchUiVisible);
        if (focus && this._searchUiVisible) {
            setTimeout(() => this.element?.querySelector("#fangSearchInput")?.focus(), 0);
        }
    }

    _openSidebarPanel(tabName) {
        const appContainer = this.element.querySelector(".fang-app-container") || this.element;
        const isOpen = appContainer.classList.contains("sidebar-panel-open");
        const activeContent = this.element.querySelector(".tab-content.active");
        if (isOpen && activeContent?.dataset.tab === tabName) {
            this._closeSidebarPanel();
            return;
        }

        const tabContents = this.element.querySelectorAll(".tab-content");
        tabContents.forEach(content => content.classList.toggle("active", content.dataset.tab === tabName));
        appContainer.classList.add("sidebar-panel-open");
        this.element.querySelectorAll(".fang-rail-btn").forEach(btn => btn.classList.remove("active"));
        this.element.querySelector(FANG_RAIL_BY_PANEL[tabName])?.classList.add("active");
    }

    _closeSidebarPanel() {
        const appContainer = this.element.querySelector(".fang-app-container") || this.element;
        appContainer.classList.remove("sidebar-panel-open");
        this.element.querySelectorAll(".fang-rail-btn").forEach(btn => btn.classList.remove("active"));
    }

    _clearSearchState() {
        this._searchQuery = "";
        this._searchIsolate = false;
        const searchInput = this.element?.querySelector("#fangSearchInput");
        const searchIsolate = this.element?.querySelector("#fangSearchIsolate");
        if (searchInput) searchInput.value = "";
        if (searchIsolate) searchIsolate.checked = false;
        this._rebuildSearchMatches();
        this.ticked();
    }

    _rebuildSearchMatches() {
        const query = this._normalizeSearchText(this._searchQuery).trim();
        if (!query) {
            this._searchMatchedNodeIds = new Set();
            this._searchMatchedLinkIndices = new Set();
            return;
        }

        const terms = query.split(/\s+/).filter(Boolean);
        const matchAllTerms = (text) => {
            const normalized = this._normalizeSearchText(text);
            return terms.every(term => normalized.includes(term));
        };

        const factionsById = new Map((this.graphData.factions || []).map(f => [f.id, this._normalizeFaction(f)]));

        const matchedNodes = new Set();
        const matchedLinks = new Set();

        // Search index is built and consumed LOCALLY per client — never synced via
        // socket. Each client computes its own visible-node set based on its own user.
        // The originalName entry below is intentionally GM-conditional so a search
        // text dump (even via dev tools) leaks nothing extra to players.
        for (const node of this.graphData.nodes) {
            if (!this._canUserSeeNode(node)) continue;
            const faction = node.factionId ? factionsById.get(node.factionId) : null;
            const factionName = this._isFactionVisibleToCurrentUser(faction) ? faction?.name || "" : "";
            const gmOriginalName = (game.user.isGM && node.originalName) || "";
            const nodeText = [
                this._getSafeNodeName(node),
                gmOriginalName,
                node.displayName,
                this._isNodeHiddenForUser(node) ? "" : node.role,
                factionName
            ].join(" ");
            if (matchAllTerms(nodeText)) matchedNodes.add(node.id);
        }

        this.graphData.links.forEach((link, index) => {
            if (!this._canUserSeeLink(link)) return;
            const linkText = [link.label, link.info].join(" ");
            if (!matchAllTerms(linkText)) return;
            matchedLinks.add(index);
        });

        this._searchMatchedNodeIds = matchedNodes;
        this._searchMatchedLinkIndices = matchedLinks;
    }

    /** Is the world running in collaborative mode (no exclusive lock)? */
    _isCollaborativeMode() {
        try {
            return game.settings.get("fang", "collaborativeEditing") === true;
        } catch (err) {
            return false;   // setting not registered yet (early boot)
        }
    }

    _canEditGraph(silent = false, allowGMOverride = false) {
        // GMs can bypass for specific functions (like sharing, spotlight, export)
        if (game.user.isGM && allowGMOverride) return true;

        // Permission is independent of the lock and always applies.
        const allowPlayerEdit = game.settings.get("fang", "allowPlayerEditing");
        if (!game.user.isGM && !allowPlayerEdit) {
            if (!silent) ui.notifications.warn(game.i18n.localize("FANG.Messages.SaveNoPermission"));
            return false;
        }

        // Collaborative mode: no exclusive lock. Saves are merged field by field, so two
        // people working on different things no longer overwrite each other — the reason
        // the lock existed in the first place. Two things still gate it: a player's edits
        // travel through a GM, so without one online nothing can be written; and edit mode
        // is a switch of your own, so a plain look at the graph cannot move anything.
        if (this._isCollaborativeMode()) {
            if (!game.user.isGM && !game.users.some(u => u.isGM && u.active)) {
                if (!silent) ui.notifications.warn(game.i18n.localize("FANG.Messages.NoGMOnline"));
                return false;
            }
            if (!this._localEditMode) {
                if (!silent) ui.notifications.warn(game.i18n.localize("FANG.Messages.EditModeRequired"));
                return false;
            }
            return true;
        }

        // Classic mode: whoever holds the lock may edit.
        const entry = game.journal.getName("FANG Graph");
        const lock = entry?.getFlag("fang", "editLock");
        if (!lock || lock.userId !== game.user.id) {
            if (!silent) {
                // Nobody holds the lock: the user simply is not in edit mode. Only name
                // someone when another person really is editing.
                const msg = lock
                    ? `${this._getLockDisplayName(lock)} ${game.i18n.localize("FANG.Messages.AlreadyEditing")}`
                    : game.i18n.localize("FANG.Messages.EditModeRequired");
                ui.notifications.warn(msg);
            }
            return false;
        }

        return true;
    }

    _updateQuickConnectButtonState() {
        const buttons = this.element?.querySelectorAll?.("#btnCanvasQuickConnect") || [];
        buttons.forEach(button => {
            button.classList.toggle("active", !!this._quickConnectMode);
            button.classList.toggle("awaiting-target", !!this._quickConnectMode && !!this._quickConnectSourceId);
        });
        this._updateCanvasEditStatus();
    }

    _updateCanvasEditStatus(message = "") {
        const status = this.element?.querySelector?.("#fangCanvasEditStatus");
        if (!status) return;

        let text = message;
        if (!text && this._quickConnectMode) {
            if (this._quickConnectSourceId) {
                const source = this.graphData.nodes.find(n => n.id === this._quickConnectSourceId);
                text = game.i18n.format("FANG.Messages.QuickConnectSourceSelected", { name: source?.name || "?" });
            } else {
                text = game.i18n.localize("FANG.Messages.QuickConnectEnabled");
            }
        }

        status.textContent = text || "";
        status.classList.toggle("hidden", !text);
    }

    _onToggleQuickConnectMode(event) {
        event?.preventDefault?.();
        if (!this._canEditGraph()) return;

        this._quickConnectMode = !this._quickConnectMode;
        this._quickConnectSourceId = null;
        this._updateQuickConnectButtonState();
    }

    async _handleQuickConnectNodeClick(node) {
        if (!this._quickConnectMode || !node) return false;
        if (!this._canEditGraph()) return true;

        if (!this._quickConnectSourceId) {
            this._quickConnectSourceId = node.id;
            this._updateQuickConnectButtonState();
            this.ticked();
            return true;
        }

        const sourceId = this._quickConnectSourceId;
        const targetId = node.id;
        if (sourceId === targetId) {
            ui.notifications.warn(game.i18n.localize("FANG.Messages.QuickConnectSameNode"));
            return true;
        }

        const sourceNode = this.graphData.nodes.find(n => n.id === sourceId);
        const targetNode = this.graphData.nodes.find(n => n.id === targetId);
        if (!sourceNode || !targetNode) {
            this._quickConnectSourceId = null;
            this._quickConnectMode = false;
            this._updateQuickConnectButtonState();
            this.ticked();
            return true;
        }

        const result = await this._promptQuickConnectLink(sourceNode, targetNode);
        if (!result?.label) {
            this._quickConnectSourceId = null;
            this._quickConnectMode = false;
            this._updateQuickConnectButtonState();
            this.ticked();
            return true;
        }

        this.graphData.links.push({ source: sourceId, target: targetId, label: result.label, directional: !!result.directional });
        Hooks.callAll("fang.linkChanged", this, this.graphData.links.at(-1), "created");
        this._quickConnectSourceId = null;
        this._quickConnectMode = false;
        this._updateQuickConnectButtonState();
        this.ticked();
        const legacyLabel = this.element.querySelector("#linkLabel");
        if (legacyLabel) legacyLabel.value = "";
        this.initSimulation();
        this.simulation.alpha(0.3).restart();
        this._rebuildSearchMatches();
        await this.saveData();
        await this._recordRelationshipHistory(sourceNode, targetNode, result.label);
        return true;
    }

    async _promptQuickConnectLink(sourceNode, targetNode, defaultLabel = "") {
        const title = game.i18n.localize("FANG.Messages.QuickConnectLabelTitle");
        const content = game.i18n.format("FANG.Messages.QuickConnectLabelContent", {
            source: this._getSafeNodeName(sourceNode),
            target: this._getSafeNodeName(targetNode)
        });
        const placeholder = game.i18n.localize("FANG.Messages.QuickConnectLabelPlaceholder");
        const escapeHtml = foundry.utils.escapeHTML ?? ((value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            "\"": "&quot;",
            "'": "&#39;"
        }[char])));

        return new Promise(resolve => {
            this._openPanelEditor({
                title,
                content: `
                    <p>${content}</p>
                    <input type="text" id="fang-quick-connect-label" value="${escapeHtml(defaultLabel)}" placeholder="${escapeHtml(placeholder)}" style="width: 100%;">
                    <label class="fang-editor-check" style="margin-top: 10px;">
                        <input type="checkbox" id="fang-quick-connect-directional">
                        ${game.i18n.localize("FANG.UI.Directional")}
                    </label>
                `,
                buttons: {
                    save: {
                        icon: '<i class="fas fa-link"></i>',
                        label: game.i18n.localize("FANG.UI.Connect"),
                        callback: html => resolve({
                            label: html.find("#fang-quick-connect-label").val().trim(),
                            directional: html.find("#fang-quick-connect-directional").is(":checked")
                        })
                    },
                    cancel: {
                        icon: '<i class="fas fa-times"></i>',
                        label: game.i18n.localize("FANG.Dialogs.BtnCancel"),
                        callback: () => resolve(null)
                    }
                },
                default: "save",
                close: () => resolve(null),
            classes: ["dialog", "fang-dialog"], width: 420
        });
        });
    }

    async _onToggleCenterNode() {
        if (!this._canEditGraph()) return;
        const selectDelete = this.element.querySelector("#deleteSelect");
        const val = selectDelete.value;

        if (!val) {
            ui.notifications.warn(game.i18n.localize("FANG.Messages.WarningNoSelect"));
            return;
        }

        const [type, id] = val.split("|");

        if (type !== "node") {
            ui.notifications.warn(game.i18n.localize("FANG.Messages.WarningNodeOnly"));
            return;
        }

        const node = this.graphData.nodes.find(n => n.id === id);
        if (node) {
            node.isCenter = !node.isCenter;

            if (node.isCenter) {
                ui.notifications.info(`${this._getSafeNodeName(node)} ${game.i18n.localize("FANG.Messages.CenterEnabled")}`);
            } else {
                ui.notifications.info(`${this._getSafeNodeName(node)} ${game.i18n.localize("FANG.Messages.CenterDisabled")}`);
            }

            this.initSimulation();
            this.simulation.alpha(0.6).restart(); // High heat to let it fly to center
            this._rebuildSearchMatches();

            // Save + sync once simulation has mostly settled (alpha < 0.05 = visually arrived)
            this.simulation.on("tick.centerSync", async () => {
                if (this.simulation.alpha() < 0.05) {
                    this.simulation.on("tick.centerSync", null); // Remove one-time listener
                    await this.saveData();
                    game.socket.emit("module.fang", { action: "refreshGraph" });
                }
            });
        }
    }

    async _onManageFactions() {
        if (!game.user.isGM) return;

        if (!this._canEditGraph(false, true)) {
            if (!game.user.isGM && game.settings.get("fang", "allowPlayerEditing")) {
                const acquired = await this._requestLock();
                if (!acquired) return;
            } else {
                return;
            }
        }

        const localize = (key, fallback) => game.i18n.localize(key) || fallback;
        const escapeHtml = foundry.utils.escapeHTML ?? ((value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            "\"": "&quot;",
            "'": "&#39;"
        }[char])));
        const confirmRemoveFactionRow = (row) => {
            if (!row) return;
            const name = row.querySelector(".faction-name")?.value?.trim() || localize("FANG.Dialogs.NewFaction", "New Faction");
            const title = game.i18n.localize("FANG.Dialogs.DeleteConfirmTitle") || "Confirm Deletion";
            const content = localize("FANG.Dialogs.DeleteFactionConfirm", "Delete this faction?");
            // DialogV2.confirm, not Dialog.confirm — the latter is the V1 framework too.
            foundry.applications.api.DialogV2.confirm({
                window: { title },
                content: `<p>${content.replace("{name}", `<strong>${escapeHtml(name)}</strong>`)}</p>`,
                yes: {
                    callback: () => {
                        const list = row.closest("#fang-factions-list");
                        row.remove();
                        // Last one gone? Then say so again, instead of leaving a blank box.
                        if (list && !list.querySelector(".fang-faction-item")) this._renderFactionsEmptyState(list);
                    }
                },
                no: { callback: () => {} }
            });
        };
        const renderFactionRow = (faction, index) => {
            const f = this._normalizeFaction(faction);
            return `
                <div class="fang-faction-item">
                    <div class="fang-faction-main-row">
                        <input type="hidden" class="faction-id" value="${escapeHtml(f.id || "")}">
                        <input type="color" class="faction-color" data-index="${index}" value="${escapeHtml(f.color || "#ffffff")}" title="${localize("FANG.UI.Color", "Color")}">
                        <input type="text" class="faction-name" data-index="${index}" value="${escapeHtml(f.name || "")}" placeholder="${localize("FANG.Dialogs.FactionNamePlaceholder", "Faction name")}">
                        <div class="faction-icon-preview">
                            <img src="${escapeHtml(f.icon || "")}" id="preview-icon-${index}" style="max-width: 100%; max-height: 100%; display: ${f.icon ? 'block' : 'none'}; object-fit: contain;">
                        </div>
                        <button type="button" class="btn file-picker fang-faction-icon-btn" data-type="image" data-target="faction-icon-${index}" title="${localize("FANG.Dialogs.ChooseFactionIcon", "Choose icon")}">
                            <i class="fas fa-file-image"></i>
                        </button>
                        <input type="hidden" class="faction-icon" id="faction-icon-${index}" data-index="${index}" value="${escapeHtml(f.icon || "")}">
                    </div>
                    <textarea class="faction-description" rows="2" placeholder="${localize("FANG.Dialogs.FactionDescriptionPlaceholder", "Short description")}">${escapeHtml(f.description || "")}</textarea>
                    <div class="fang-faction-visibility-row">
                        <label><input type="checkbox" class="faction-player-visible" ${f.playerVisible !== false ? 'checked' : ''}> ${localize("FANG.Dialogs.FactionVisibleToPlayers", "Visible to players")}</label>
                        <label><input type="checkbox" class="faction-show-legend-player" ${f.showInLegendForPlayers !== false ? 'checked' : ''}> ${localize("FANG.Dialogs.FactionLegendForPlayers", "Player legend")}</label>
                        <label><input type="checkbox" class="faction-show-lines-player" ${f.showLinesForPlayers !== false ? 'checked' : ''}> ${localize("FANG.Dialogs.FactionLinesForPlayers", "Player lines")}</label>
                    </div>
                    <div class="fang-faction-actions-row">
                        <button type="button" class="btn danger-btn btn-delete-faction fang-faction-delete-btn" data-index="${index}" title="${localize("FANG.Dialogs.DeleteFaction", "Delete faction")}">
                            <i class="fas fa-trash"></i> ${localize("FANG.Dialogs.DeleteFaction", "Delete faction")}
                        </button>
                    </div>
                </div>
            `;
        };

        const factionsHtml = this.graphData.factions.map((f, index) => renderFactionRow(f, index)).join("");
        const dialogContent = `
            <div class="fang-faction-manager">
                <p class="fang-editor-lead">${game.i18n.localize("FANG.UI.ManageFactionsHint")}</p>
                <div id="fang-factions-list" class="${this.graphData.factions.length ? "" : "is-empty"}">${factionsHtml || this._renderFactionsEmptyState()}</div>
                <button type="button" id="fang-add-faction-btn" class="btn fang-add-faction-btn">
                    <i class="fas fa-plus"></i> ${localize("FANG.Dialogs.BtnAddFaction", "Add Faction")}
                </button>
            </div>
        `;

        await this._openPanelEditor({
            title: game.i18n.localize("FANG.UI.ManageFactions"),
            content: dialogContent,
            render: (html) => {
                html.find("#fang-add-faction-btn").on("click", () => {
                    const list = html.find("#fang-factions-list");
                    // The empty state lives inside the list — drop it before counting, or it
                    // would both stay on screen next to the new row and be counted as one.
                    list.removeClass("is-empty").find(".fang-empty-state").remove();
                    const newIndex = list.children().length;
                    const randomColor = '#' + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0');
                    list.append(renderFactionRow({
                        id: "",
                        name: localize("FANG.Dialogs.NewFaction", "New Faction"),
                        color: randomColor,
                        icon: null,
                        description: "",
                        playerVisible: true,
                        showInLegendForPlayers: true,
                        showLinesForPlayers: true
                    }, newIndex));

                    html.find(`.btn-delete-faction[data-index='${newIndex}']`).on("click", (e) => {
                        confirmRemoveFactionRow(e.currentTarget.closest(".fang-faction-item"));
                    });
                });

                html.find(".file-picker").on("click", (event) => {
                    event.preventDefault();
                    const button = event.currentTarget;
                    const targetInput = button.dataset.target;
                    new foundry.applications.apps.FilePicker.implementation({
                        type: "image",
                        callback: (path) => {
                            html.find(`#${targetInput}`).val(path);
                            const index = targetInput.split("-").pop();
                            const previewImg = html.find(`#preview-icon-${index}`);
                            previewImg.attr("src", path);
                            previewImg.show();
                        }
                    }).render(true);
                });

                html.find(".btn-delete-faction").on("click", (e) => {
                    confirmRemoveFactionRow(e.currentTarget.closest(".fang-faction-item"));
                });
            },
            buttons: {
                save: {
                    icon: '<i class="fas fa-save"></i>',
                    label: game.i18n.localize("FANG.Dialogs.BtnSave"),
                    callback: async (html) => {
                        const previousFactionVisibility = new Map((this.graphData.factions || []).map(f => [f.id, this._normalizeFaction(f).playerVisible !== false]));
                        // The lines/legend switches moved to the Affiliation panel — this
                        // dialog manages factions, the panel controls how they are shown.
                        // (Reading them here would now find nothing and silently turn the
                        // faction display off on every save.)
                        const newFactions = [];
                        html.find(".fang-faction-item").each((i, el) => {
                            const factionIdFromInput = $(el).find(".faction-id").val();
                            const name = $(el).find(".faction-name").val().trim();
                            const color = $(el).find(".faction-color").val();
                            const icon = $(el).find(".faction-icon").val().trim();
                            const description = $(el).find(".faction-description").val().trim();
                            const playerVisible = $(el).find(".faction-player-visible").is(":checked");
                            const showInLegendForPlayers = $(el).find(".faction-show-legend-player").is(":checked");
                            const showLinesForPlayers = $(el).find(".faction-show-lines-player").is(":checked");

                            if (name) {
                                const existingFaction = factionIdFromInput ? this.graphData.factions.find(f => f.id === factionIdFromInput) : null;
                                newFactions.push({
                                    id: existingFaction ? existingFaction.id : foundry.utils.randomID(),
                                    name,
                                    color,
                                    icon: icon !== "" ? icon : null,
                                    description,
                                    playerVisible,
                                    showInLegendForPlayers,
                                    showLinesForPlayers,
                                    x: existingFaction && existingFaction.x !== undefined ? existingFaction.x : this.width / 2 + (Math.random() - 0.5) * 100,
                                    y: existingFaction && existingFaction.y !== undefined ? existingFaction.y : this.height / 2 + (Math.random() - 0.5) * 100,
                                    externalSource: existingFaction?.externalSource ? foundry.utils.duplicate(existingFaction.externalSource) : null,
                                    externalMeta: existingFaction?.externalMeta ? foundry.utils.duplicate(existingFaction.externalMeta) : null
                                });
                            }
                        });

                        const keptFactionIds = new Set(newFactions.map(f => f.id));
                        this.graphData.nodes.forEach(node => {
                            this._setNodeFactionIds(node, this._getNodeFactionIds(node).filter(id => keptFactionIds.has(id)));
                        });

                        this.graphData.factions = newFactions.map(f => this._normalizeFaction(f));
                        this.initSimulation();
                        this.simulation.alpha(0.05).restart();
                        await this.saveData();
                        for (const faction of this.graphData.factions) {
                            const wasVisible = previousFactionVisibility.get(faction.id);
                            if (wasVisible === false && faction.playerVisible !== false) {
                                const members = this.graphData.nodes.filter(node => this._nodeBelongsToFaction(node, faction.id));
                                for (const member of members) await this._recordFactionAssignedHistory(member, faction);
                            }
                        }
                    }
                },
                cancel: {
                    icon: '<i class="fas fa-times"></i>',
                    label: game.i18n.localize("FANG.Dialogs.BtnCancel")
                }
            },
            default: "save",
            classes: ["dialog", "fang-dialog"],
            width: 560,
            height: 620,
            resizable: true
        });
    }

    async _onManageZones() {
        if (!game.user?.isGM) return;
        // An add-on with a place manager of its own takes over, so there is one place to
        // manage places, not two that look different.
        if (Hooks.call("fang.manageZones", this) === false) return;
        const zones = Array.isArray(this.graphData.zones) ? this.graphData.zones.map(z => this._normalizeZone(z)) : [];
        const escapeHtml = (value) => this._escapeHtml(value);
        const localize = (key, fallback) => this._localize(key, fallback);

        // How many characters sit in each zone? A zone is only drawn on the canvas once
        // it has members, so without this the manager gives no clue why a freshly
        // created zone stays invisible.
        const memberCount = (zoneId) => (this.graphData.nodes || []).filter(n => n.zoneId === zoneId).length;

        const renderZoneRow = (zone, index) => `
            <div class="fang-faction-item fang-zone-item">
                <div class="fang-faction-main-row">
                    <input type="hidden" class="zone-id" value="${escapeHtml(zone.id || "")}">
                    <input type="color" class="zone-color" value="${escapeHtml(zone.color || "#d4af37")}">
                    <input type="text" class="zone-name" value="${escapeHtml(zone.name || "")}" placeholder="${escapeHtml(localize("FANG.Zones.NamePlaceholder", "Zone name"))}">
                </div>
                <textarea class="zone-description" rows="2" placeholder="${escapeHtml(localize("FANG.Zones.DescriptionPlaceholder", "Short zone description"))}">${escapeHtml(zone.description || "")}</textarea>
                ${(() => {
                    const count = memberCount(zone.id);
                    return count
                        ? `<p class="fang-zone-members"><i class="fas fa-user-group" aria-hidden="true"></i> ${escapeHtml(localize("FANG.Zones.MemberCount", "{count} characters in this zone").replace("{count}", count))}</p>`
                        : `<p class="fang-zone-members is-empty"><i class="fas fa-circle-info" aria-hidden="true"></i> ${escapeHtml(localize("FANG.Zones.EmptyHint", "No characters yet — the zone stays hidden on the canvas until you assign some (right-click a character, Edit)."))}</p>`;
                })()}
                <div class="fang-faction-visibility-row">
                    <label><input type="checkbox" class="zone-player-visible" ${zone.playerVisible !== false ? "checked" : ""}> ${escapeHtml(localize("FANG.Zones.VisibleToPlayers", "Visible to players"))}</label>
                </div>
                <div class="fang-faction-actions-row">
                    <button type="button" class="btn danger-btn btn-delete-zone fang-faction-delete-btn" data-index="${index}">
                        <i class="fas fa-trash"></i> ${escapeHtml(localize("FANG.Zones.Delete", "Delete zone"))}
                    </button>
                </div>
            </div>`;

        await this._openPanelEditor({
            title: localize("FANG.Zones.Title", "Affiliation Zones"),
            content: `
                <div class="fang-faction-manager">
                    <p class="fang-editor-lead">${escapeHtml(localize("FANG.Zones.Hint", "Create campaign zones such as cities, regions, organizations, courts, or underworld groups."))}</p>
                    <div id="fang-zones-list" class="${zones.length ? "" : "is-empty"}">${zones.map(renderZoneRow).join("")}${zones.length ? "" : `
                        <div class="fang-empty-state">
                            <i class="fas fa-location-dot"></i>
                            <p class="fang-empty-state__title">${escapeHtml(localize("FANG.Zones.NoZonesTitle", "No locations yet"))}</p>
                            <p class="fang-empty-state__hint">${escapeHtml(localize("FANG.Zones.NoZonesHint", "Add a location, then assign characters to it via right-click → Edit."))}</p>
                        </div>`}</div>
                    <button type="button" id="fang-add-zone-btn" class="btn fang-add-faction-btn">
                        <i class="fas fa-plus"></i> ${escapeHtml(localize("FANG.Zones.Add", "Add zone"))}
                    </button>
                </div>`,
            render: (html) => {
                html.find("#fang-add-zone-btn").on("click", () => {
                    const list = html.find("#fang-zones-list");
                    // Drop the empty state before counting — it sits inside the list.
                    list.removeClass("is-empty").find(".fang-empty-state").remove();
                    list.append(renderZoneRow(this._normalizeZone({ name: localize("FANG.Zones.NewZone", "New Zone") }), list.children().length));
                });
                html.on("click", ".btn-delete-zone", (event) => {
                    const row = event.currentTarget.closest(".fang-zone-item");
                    const list = row?.closest("#fang-zones-list");
                    row?.remove();
                    // Last one gone? Bring the hint back rather than leave a blank box.
                    if (list && !list.querySelector(".fang-zone-item")) {
                        list.classList.add("is-empty");
                        list.innerHTML = `
                            <div class="fang-empty-state">
                                <i class="fas fa-location-dot"></i>
                                <p class="fang-empty-state__title">${escapeHtml(localize("FANG.Zones.NoZonesTitle", "No locations yet"))}</p>
                                <p class="fang-empty-state__hint">${escapeHtml(localize("FANG.Zones.NoZonesHint", "Add a location, then assign characters to it via right-click → Edit."))}</p>
                            </div>`;
                    }
                });
            },
            buttons: {
                save: {
                    icon: '<i class="fas fa-save"></i>',
                    label: localize("FANG.Dialogs.BtnSave", "Save"),
                    callback: async (html) => {
                        const nextZones = [];
                        const before = new Map(zones.map(z => [z.id, z]));
                        html.find(".fang-zone-item").each((_, el) => {
                            const id = $(el).find(".zone-id").val() || foundry.utils.randomID();
                            const name = $(el).find(".zone-name").val()?.trim();
                            if (!name) return;
                            // The list shows only some fields; image, rooms and alias stay.
                            nextZones.push(this._normalizeZone({
                                ...(before.get(id) ?? {}),
                                id,
                                name,
                                color: $(el).find(".zone-color").val() || "#d4af37",
                                description: $(el).find(".zone-description").val()?.trim() || "",
                                playerVisible: $(el).find(".zone-player-visible").is(":checked")
                            }));
                        });
                        const zoneIds = new Set(nextZones.map(z => z.id));
                        this.graphData.zones = nextZones;
                        // A place removed here: what lay in it moves up one level.
                        for (const gone of zones.filter(z => !zoneIds.has(z.id))) {
                            for (const z of nextZones) if (z.parentId === gone.id) z.parentId = zoneIds.has(gone.parentId) ? gone.parentId : null;
                        }
                        this.graphData.nodes.forEach(node => {
                            if (node.zoneId && !zoneIds.has(node.zoneId)) node.zoneId = null;
                        });
                        await this.saveData();
                        this.ticked();
                    }
                },
                cancel: { icon: '<i class="fas fa-times"></i>', label: localize("FANG.Dialogs.BtnCancel", "Cancel") }
            },
            default: "save",
            classes: ["dialog", "fang-dialog"], width: 620, height: 620, resizable: true
        });
    }

    _onDragOver(event) {
        event.preventDefault(); // Necessary to allow dropping
    }

    async _onDrop(event) {
        if (!this._canEditGraph()) return;
        event.preventDefault();
        if (!this._canEditGraph()) return;
        let data;
        try {
            data = JSON.parse(event.dataTransfer.getData("text/plain"));
        } catch (err) {
            return; // Not valid JSON, ignore
        }

        const isActorDrop = data.type === "Actor";
        const isJournalDrop = data.type === "JournalEntry" || data.type === "JournalEntryPage";

        // Anything else is offered to add-ons, with the drop point in graph coordinates
        // and the node it landed on, if any.
        if (!isActorDrop && !isJournalDrop) {
            const pos = this._getCanvasPointerPosition(event);
            if (!pos) return;
            Hooks.callAll("fang.drop", this, { data, x: pos.x, y: pos.y, targetNode: this._findNodeAt(pos.x, pos.y) });
            return;
        }
        if (!data.uuid) return;

        const droppedDoc = await fromUuid(data.uuid);
        if (!droppedDoc) return;

        if (!this.transform) return;

        // Convert mouse coordinates to canvas coordinate space
        const bounds = this.canvas.getBoundingClientRect();
        const mouseX = event.clientX - bounds.left;
        const mouseY = event.clientY - bounds.top;

        const x = this.transform.invertX(mouseX);
        const y = this.transform.invertY(mouseY);

        // Check if dropped ON an existing node
        const s2 = (30 * 30); // Base radius squared
        let targetNode = null;
        let minD2 = s2;

        for (let node of this._getVisibleNodesForUser()) {
            const dx = x - node.x;
            const dy = y - node.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < minD2) {
                targetNode = node;
                minD2 = d2;
            }
        }

        if (isJournalDrop) {
            // GM notes and quest links are the GM's to set; a player's drop would also name
            // the character it landed on.
            if (!game.user.isGM) return;
            if (!targetNode) {
                ui.notifications.warn(game.i18n.localize("FANG.Notify.DropOnNode"));
                return;
            }

            const title = (game.i18n.localize("FANG.Dialogs.AssignJournalTitle") || "Assign Journal to {actor}").replace("{actor}", this._getSafeNodeName(targetNode));
            const contentString = "<p>" + (game.i18n.localize("FANG.Dialogs.AssignJournalContent") || "Select how you want to link the journal <strong>{journal}</strong> to <strong>{actor}</strong>.")
                .replace("{journal}", droppedDoc.name)
                .replace("{actor}", this._getSafeNodeName(targetNode)) + "</p>";

            this._openDialog({
                title: title,
                content: contentString,
                buttons: {
                    gm: {
                        icon: '<i class="fas fa-book"></i>',
                        label: game.i18n.localize("FANG.Dialogs.GMNotesTitle") || "GM Private Notes",
                        callback: async () => {
                            targetNode.journalUuid = data.uuid;
                            targetNode._gmJournalName = droppedDoc.name;
                            await this.saveData();
                            ui.notifications.info(game.i18n.format("FANG.Notify.GmNoteLinked", { name: this._getSafeNodeName(targetNode) }));
                        }
                    },
                    quest: {
                        icon: '<i class="fas fa-scroll"></i>',
                        label: game.i18n.localize("FANG.Dialogs.QuestLogTitle") || "Public Quest Log",
                        callback: async () => {
                            if (!targetNode.questUuids) targetNode.questUuids = [];
                            const alreadyLinked = targetNode.questUuids.some(q => q.uuid === data.uuid);
                            let droppedQuest = null;
                            if (!alreadyLinked) {
                                droppedQuest = { uuid: data.uuid, name: this._getJournalDocumentTitle(droppedDoc), visibleToPlayers: false, status: "open" };
                                targetNode.questUuids.push(droppedQuest);
                            }
                            this._syncQuestGiverMark(targetNode);
                            this.ticked();
                            await this.saveData();
                            if (droppedQuest) this._emitQuestChanged(targetNode, droppedQuest, "linked", "fang");
                            ui.notifications.info(game.i18n.format("FANG.Notify.QuestLogLinked", { name: this._getSafeNodeName(targetNode) }));
                        }
                    }
                },
                default: "gm",
                render: html => {
                    html.find(".dialog-buttons").css({
                        "align-items": "stretch"
                    });
                    html.find(".dialog-button").css({
                        "white-space": "normal",
                        "display": "flex",
                        "flex-direction": "column",
                        "align-items": "center",
                        "justify-content": "center",
                        "gap": "5px",
                        "min-height": "60px",
                        "padding": "5px"
                    });
                },
            classes: ["dialog", "fang-dialog"], width: 420
        });
            return;
        }

        // From here, we handle Actor drops
        const actor = droppedDoc;

        // A player's drop of an actor that is already in the graph, but hidden or not shown
        // to them, would move that character to the pointer or link it, and so say who it is.
        const vorhanden = this.graphData.nodes.find(n => n.id === actor.id || n.actorId === actor.id);
        if (!game.user.isGM && vorhanden && (!this._canUserSeeNode(vorhanden) || this._isNodeHiddenForUser(vorhanden))) {
            ui.notifications.warn(game.i18n.localize("FANG.Messages.ActorDropNotAllowed"));
            return;
        }

        if (targetNode) {
            const openFastLinkDialog = () => {
                if (targetNode.id === actor.id || targetNode.actorId === actor.id) {
                    ui.notifications.warn(game.i18n.localize("FANG.Messages.WarningSelfLink"));
                    return;
                }

                const title = game.i18n.localize("FANG.Dialogs.FastLinkTitle");
                const contentString = game.i18n.localize("FANG.Dialogs.FastLinkContent")
                    .replace("{source}", actor.name)
                    .replace("{target}", this._getSafeNodeName(targetNode));
                const lblLabel = game.i18n.localize("FANG.Dialogs.LabelInput");
                const lblDir = game.i18n.localize("FANG.Dialogs.DirectionalInput");
                const btnConn = game.i18n.localize("FANG.Dialogs.BtnConnect");
                const btnCancel = game.i18n.localize("FANG.Dialogs.BtnCancel");

                const dialogContent = `
                    <p><strong>${contentString}</strong></p>
                    <div class="form-group">
                        <label>${lblLabel}:</label>
                        <div class="form-fields">
                            <input type="text" id="fang-fast-label" style="width: 100%;">
                        </div>
                    </div>
                    <div class="form-group">
                        <label>${lblDir}:</label>
                        <div class="form-fields">
                            <input type="checkbox" id="fang-fast-dir">
                        </div>
                    </div>
                `;

                this._openDialog({
                    title: title,
                    content: dialogContent,
                    buttons: {
                        connect: {
                            icon: '<i class="fas fa-link"></i>',
                            label: btnConn,
                            callback: async (html) => {
                                const labelStr = html.find("#fang-fast-label").val().trim();
                                const isDir = html.find("#fang-fast-dir").is(":checked");

                                // Find or create the source node
                                let sourceNode = this.graphData.nodes.find(n => n.id === actor.id || n.actorId === actor.id);
                                let createdSourceNode = false;
                                if (!sourceNode) {
                                    const visibility = await this._promptActorDropVisibility(actor);
                                    if (!visibility) return;
                                    // Add near target to make the simulation look nice
                                    let generatedLorePageId = null;
                                    const entry = await this.getJournalEntry();
                                    if (entry) {
                                        const matchingPage = entry.pages.find(p => p.name === "Lore: " + actor.name);
                                        if (matchingPage) generatedLorePageId = matchingPage.id;
                                    }

                                    sourceNode = {
                                        id: actor.id, actorId: actor.id, isPlaceholder: false, placeholderType: null, img: actor.prototypeToken?.texture?.src || actor.img || null,
                                        name: actor.name, originalName: actor.name,
                                        x: x - 20, y: y - 20,
                                        hidden: visibility.hidden,
                                        gmOnly: visibility.gmOnly === true,
                                        secretKind: visibility.gmOnly ? "secret" : "",
                                        displayName: visibility.displayName || "", playerNotes: "", showHiddenQuestsToPlayers: true, conditions: [],
                                        playerLorePageId: generatedLorePageId
                                    };

                                    if (!generatedLorePageId) {
                                        const legacyLore = actor.getFlag("fang", "legacyLore");
                                        if (legacyLore) sourceNode.lore = legacyLore;
                                    }

                                    this.graphData.nodes.push(sourceNode);
                                    this._rememberDropPosition(sourceNode);
                                    createdSourceNode = true;
                                }

                                this.graphData.links.push({
                                    source: sourceNode.id,
                                    target: targetNode.id,
                                    label: labelStr,
                                    directional: isDir,
                                    relationshipType: "",
                                    questStatus: "",
                                    gmOnly: sourceNode.gmOnly === true || targetNode.gmOnly === true
                                });
                                Hooks.callAll("fang.linkChanged", this, this.graphData.links.at(-1), "created");

                                this.initSimulation();
                                this.simulation.alpha(0.3).restart();
                                this._rebuildSearchMatches();
                                await this.saveData();
                                if (createdSourceNode) await this._recordNodeAppearedHistory(sourceNode);
                                await this._recordRelationshipHistory(sourceNode, targetNode, labelStr);
                            }
                        },
                        cancel: {
                            icon: '<i class="fas fa-times"></i>',
                            label: btnCancel
                        }
                    },
                    default: "connect",
            classes: ["dialog", "fang-dialog"],
                    width: 400
        });
            };

            const actorAlreadyOnCanvas = this.graphData.nodes.some(n =>
                n.id !== targetNode.id && (n.id === actor.id || n.actorId === actor.id)
            );

            if (targetNode.isPlaceholder && targetNode.placeholderType !== "item" && game.user.isGM && !actorAlreadyOnCanvas) {
                const title = game.i18n.localize("FANG.Placeholder.DropTitle") || "Actor dropped on placeholder";
                const content = (game.i18n.localize("FANG.Placeholder.DropContent") || "Do you want to replace <strong>{target}</strong> with <strong>{actor}</strong>, or create a relationship?")
                    .replace("{target}", this._getSafeNodeName(targetNode))
                    .replace("{actor}", actor.name);
                this._openDialog({
                    title,
                    content: `<p>${content}</p>`,
                    buttons: {
                        replace: {
                            icon: '<i class="fas fa-random"></i>',
                            label: game.i18n.localize("FANG.Placeholder.DropReplace") || "Replace placeholder",
                            callback: async () => {
                                await this._applyActorToPlaceholder(targetNode, actor, { keepName: false, keepRole: true, keepAlias: true });
                            }
                        },
                        connect: {
                            icon: '<i class="fas fa-link"></i>',
                            label: game.i18n.localize("FANG.Placeholder.DropConnect") || "Create relationship",
                            callback: () => openFastLinkDialog()
                        },
                        cancel: { icon: '<i class="fas fa-times"></i>', label: game.i18n.localize("FANG.Dialogs.BtnCancel") || "Cancel" }
                    },
                    default: "replace",
            classes: ["dialog", "fang-dialog"], width: 460
        });
            } else {
                openFastLinkDialog();
            }

        } else {
            // Scenario 1: Dropped on empty canvas -> Add the node immediately without prompting
            let existingNode = this.graphData.nodes.find(n => n.id === actor.id || n.actorId === actor.id);
            let createdNode = null;
            if (existingNode) {
                // If it already exists, just move it to the new mouse location
                existingNode.x = x;
                existingNode.y = y;
                existingNode.fx = null;
                existingNode.fy = null;
            } else {
                // Add new node at precise location with a tiny random offset to prevent perfect stacking
                const visibility = await this._promptActorDropVisibility(actor);
                if (!visibility) return;
                const jitterX = x + (Math.random() - 0.5) * 5;
                const jitterY = y + (Math.random() - 0.5) * 5;

                let generatedLorePageId = null;
                const entry = await this.getJournalEntry();
                if (entry) {
                    const matchingPage = entry.pages.find(p => p.name === "Lore: " + actor.name);
                    if (matchingPage) {
                        generatedLorePageId = matchingPage.id;
                        ui.notifications.info(game.i18n.format("FANG.Notify.LoreAutoLinked", { name: actor.name }));
                    }
                }

                const newNode = {
                    id: actor.id,
                    actorId: actor.id,
                    isPlaceholder: false,
                    placeholderType: null,
                    img: actor.prototypeToken?.texture?.src || actor.img || null,
                    name: actor.name,
                    originalName: actor.name,
                    role: null,
                    factionId: null,
                    x: jitterX,
                    y: jitterY,
                    hidden: visibility.hidden,
                    gmOnly: visibility.gmOnly === true,
                    secretKind: visibility.gmOnly ? "secret" : "",
                    displayName: visibility.displayName || "",
                    playerNotes: "",
                    showHiddenQuestsToPlayers: true,
                    conditions: [],
                    playerLorePageId: generatedLorePageId
                };

                if (!generatedLorePageId) {
                    const legacyLore = actor.getFlag("fang", "legacyLore");
                    if (legacyLore) newNode.lore = legacyLore;
                }

                this.graphData.nodes.push(newNode);
                this._rememberDropPosition(newNode);
                createdNode = newNode;
            }

            this.initSimulation();
            this.simulation.alpha(0.8).restart();
            this._rebuildSearchMatches();
            await this.saveData();
            if (createdNode) await this._recordNodeAppearedHistory(createdNode);
        }
    }


    /**
     * The outline of a token. Characters are round; a node with shape "square" (an item,
     * placed by an add-on) gets a rounded square, and every ring around it follows.
     */
    _tokenPath(node, x, y, r) {
        this.context.beginPath();
        if (node?.shape === "square") this.context.roundRect(x - r, y - r, r * 2, r * 2, r * 0.22);
        else this.context.arc(x, y, r, 0, Math.PI * 2);
    }

    /** The visible node under a point in graph coordinates, or null. */
    _findNodeAt(x, y, radius = 30) {
        let found = null;
        let best = radius * radius;
        for (const node of this._getVisibleNodesForUser()) {
            const d2 = (x - node.x) ** 2 + (y - node.y) ** 2;
            if (d2 < best) { found = node; best = d2; }
        }
        return found;
    }

    _getCanvasPointerPosition(event) {
        if (!this.transform || !this.canvas) return null;
        const bounds = this.canvas.getBoundingClientRect();
        const mouseX = event.clientX - bounds.left;
        const mouseY = event.clientY - bounds.top;
        const x = this.transform.invertX(mouseX);
        const y = this.transform.invertY(mouseY);
        return { mouseX, mouseY, x, y };
    }

    _getLinkEndpointId(endpoint) {
        return typeof endpoint === "object" ? endpoint?.id : endpoint;
    }

    /**
     * Copy an object for persistence, dropping only the listed runtime fields.
     * Deny-list on purpose: any field we do not explicitly reject gets saved, so new
     * features cannot lose their data by forgetting to register a field here.
     * Values are deep-cloned so the stored snapshot never aliases live objects.
     */
    _serializeForStorage(source, runtimeFields = []) {
        const out = {};
        for (const [key, value] of Object.entries(source ?? {})) {
            if (runtimeFields.includes(key)) continue;
            if (value === undefined) continue;
            out[key] = value;
        }
        try {
            return foundry.utils.duplicate(out);
        } catch (err) {
            // Should not happen once runtime fields are stripped, but a single bad node
            // must never take the whole save down.
            console.error("FANG | Could not serialize graph element, storing shallow copy.", err, source);
            return { ...out };
        }
    }

    _findNodeAtCanvasPoint(x, y, threshold = 30) {
        let clickedNode = null;
        let minD2 = threshold * threshold;

        for (let node of this._getVisibleNodesForUser()) {
            const dx = x - node.x;
            const dy = y - node.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < minD2) {
                clickedNode = node;
                minD2 = d2;
            }
        }
        return clickedNode;
    }

    _findLinkIndexAtCanvasPoint(x, y, threshold = 15) {
        let clickedLinkIndex = -1;
        let minLDist = threshold / (this.transform?.k || 1);

        this.graphData.links.forEach((link, idx) => {
            if (!this._canUserSeeLink(link)) return;
            const s = link.source;
            const t = link.target;
            if (!s || !t || s.x === undefined || t.x === undefined) return;

            let dist;
            const pairInfo = this._linkCounts ? this._linkCounts[link.pairKey] : null;
            const totalParams = pairInfo ? pairInfo.total : 1;

            if (totalParams === 1) {
                dist = this._pointToSegmentDistance({ x, y }, s, t);
            } else {
                const linkIndex = pairInfo.links.indexOf(idx);
                const offsetMultiplier = (totalParams % 2 === 0)
                    ? (linkIndex % 2 === 0 ? 1 : -1) * (Math.floor(linkIndex / 2) + 0.5)
                    : (linkIndex === 0 ? 0 : (linkIndex % 2 === 0 ? 1 : -1) * Math.floor((linkIndex + 1) / 2));

                const ddx = t.x - s.x;
                const ddy = t.y - s.y;
                const ddist = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
                const spreadDistance = 12 + (ddist * 0.05) + (totalParams * 4);
                const finalOffset = offsetMultiplier * spreadDistance;
                const isCanonical = this._getLinkEndpointId(link.source) < this._getLinkEndpointId(link.target);
                const cDx = isCanonical ? ddx : -ddx;
                const cDy = isCanonical ? ddy : -ddy;
                const nx = -cDy / ddist;
                const ny = cDx / ddist;
                const midX = (s.x + t.x) / 2;
                const midY = (s.y + t.y) / 2;
                const ctrlX = midX + nx * finalOffset * 2;
                const ctrlY = midY + ny * finalOffset * 2;

                const numSamples = 25;
                let minDistToCurve = Infinity;
                let prevPx, prevPy;
                for (let step = 0; step <= numSamples; step++) {
                    const tVal = step / numSamples;
                    const u = 1 - tVal;
                    const px = (u * u) * s.x + 2 * u * tVal * ctrlX + (tVal * tVal) * t.x;
                    const py = (u * u) * s.y + 2 * u * tVal * ctrlY + (tVal * tVal) * t.y;
                    if (step > 0) {
                        const segDist = this._pointToSegmentDistance({ x, y }, { x: prevPx, y: prevPy }, { x: px, y: py });
                        if (segDist < minDistToCurve) minDistToCurve = segDist;
                    }
                    prevPx = px;
                    prevPy = py;
                }
                dist = minDistToCurve;
            }

            if (dist < minLDist) {
                clickedLinkIndex = idx;
                minLDist = dist;
            }
        });
        return clickedLinkIndex;
    }

    _onCanvasDoubleClick(event) {
        const pos = this._getCanvasPointerPosition(event);
        if (!pos) return;

        const clickedNode = this._findNodeAtCanvasPoint(pos.x, pos.y);

        if (clickedNode) {
            // A hidden character's sheet would show who it really is, and a permission error
            // that there is a real actor behind it.
            if (this._isNodeHiddenForUser(clickedNode)) return;
            const actor = this._getNodeActor(clickedNode);
            if (actor) {
                actor.sheet.render(true);
            } else {
                ui.notifications.warn(game.i18n.localize("FANG.Messages.ActorNotFound"));
            }
        }
    }

    _positionFloatingMenu(menu, mouseX, mouseY) {
        if (!menu) return;
        const container = this.element?.querySelector(".canvas-container") || this.element;
        const bounds = container?.getBoundingClientRect?.();
        if (!bounds) {
            menu.style.left = `${mouseX}px`;
            menu.style.top = `${mouseY}px`;
            return;
        }

        const margin = 8;
        const menuWidth = menu.offsetWidth || 220;
        const menuHeight = menu.offsetHeight || 44;
        const maxX = Math.max(margin, bounds.width - menuWidth - margin);
        const maxY = Math.max(margin, bounds.height - menuHeight - margin);
        const left = Math.min(Math.max(mouseX, margin), maxX);
        const top = Math.min(Math.max(mouseY, margin), maxY);

        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
    }

    _showContextMenu(node, mouseX, mouseY) {
        const menu = this.element.querySelector("#fang-context-menu");
        if (!menu) return;
        // Whatever found the node, a menu for one the user may not see would say that
        // something lies there, and offer to delete it.
        if (!this._canUserSeeNode(node)) return;

        menu.style.left = `${mouseX}px`;
        menu.style.top = `${mouseY}px`;
        menu.classList.remove("hidden");

        // The hover tooltip (the pin note) would sit on top of the menu otherwise.
        if (this._hoverTimeout) { clearTimeout(this._hoverTimeout); this._hoverTimeout = null; }
        this._tooltipVisibleForNode = null;
        this.element.querySelector("#fang-tooltip")?.classList.add("hidden");

        const btnInfo = menu.querySelector("#ctxInfo");
        const btnEdit = menu.querySelector("#ctxEditActor");
        const btnSpotlight = menu.querySelector("#ctxSpotlight");
        const btnQuests = menu.querySelector("#ctxQuests");
        const btnHistory = menu.querySelector("#ctxHistory");
        const btnDelete = menu.querySelector("#ctxDeleteNode");
        const btnUnpin = menu.querySelector("#ctxUnpinNode");
        const btnZone = menu.querySelector("#ctxAssignZone");
        const newBtnZone = btnZone ? btnZone.cloneNode(true) : null;
        if (btnZone && newBtnZone) btnZone.parentNode.replaceChild(newBtnZone, btnZone);

        const newBtnUnpin = btnUnpin ? btnUnpin.cloneNode(true) : null;
        if (btnUnpin && newBtnUnpin) btnUnpin.parentNode.replaceChild(newBtnUnpin, btnUnpin);

        const newBtnInfo = btnInfo ? btnInfo.cloneNode(true) : null;
        const newBtnEdit = btnEdit ? btnEdit.cloneNode(true) : null;
        const newBtnSpotlight = btnSpotlight ? btnSpotlight.cloneNode(true) : null;
        const newBtnQuests = btnQuests ? btnQuests.cloneNode(true) : null;
        const newBtnHistory = btnHistory ? btnHistory.cloneNode(true) : null;
        const newBtnDelete = btnDelete ? btnDelete.cloneNode(true) : null;

        if (btnInfo && newBtnInfo) btnInfo.parentNode.replaceChild(newBtnInfo, btnInfo);
        if (btnEdit && newBtnEdit) btnEdit.parentNode.replaceChild(newBtnEdit, btnEdit);
        if (btnSpotlight && newBtnSpotlight) btnSpotlight.parentNode.replaceChild(newBtnSpotlight, btnSpotlight);
        if (btnQuests && newBtnQuests) btnQuests.parentNode.replaceChild(newBtnQuests, btnQuests);
        if (btnHistory && newBtnHistory) btnHistory.parentNode.replaceChild(newBtnHistory, btnHistory);
        if (btnDelete && newBtnDelete) btnDelete.parentNode.replaceChild(newBtnDelete, btnDelete);

        const hasLock = this._canEditGraph(true);
        const canViewNode = this._canUseGraphAction("viewNode", node);
        const canSpotlightNode = this._canUseGraphAction("spotlightNode", node);
        const hasQuests = !!this._getNodeQuestsForUser(node).length;

        if (newBtnInfo) newBtnInfo.style.display = canViewNode ? "flex" : "none";
        if (newBtnSpotlight) newBtnSpotlight.style.display = canSpotlightNode ? "flex" : "none";
        if (newBtnQuests) newBtnQuests.style.display = this._canUseGraphAction("manageQuests", node) ? "flex" : "none";
        if (newBtnHistory) newBtnHistory.style.display = canViewNode ? "flex" : "none";
        // Same rule as on a connection: shown, and locked with the reason when editing is
        // off. What a player may never do (edit a node they cannot view) stays hidden.
        if (newBtnEdit) {
            newBtnEdit.style.display = (game.user.isGM || canViewNode) ? "flex" : "none";
            this._markMenuItemLocked(newBtnEdit, !hasLock);
        }
        if (newBtnDelete) {
            newBtnDelete.style.display = "flex";
            this._markMenuItemLocked(newBtnDelete, !hasLock);
        }
        if (newBtnZone) {
            newBtnZone.style.display = (game.user.isGM || canViewNode) ? "flex" : "none";
            this._markMenuItemLocked(newBtnZone, !hasLock);
            newBtnZone.addEventListener("click", () => { menu.classList.add("hidden"); this._openAssignZone(node); });
        }
        Hooks.callAll("fang.nodeMenu", this, { node, hasLock, items: { edit: newBtnEdit, delete: newBtnDelete } });
        this._renderExtensionMenuItems(menu, "node", node);
        if (newBtnUnpin) {
            newBtnUnpin.style.display = "flex";
            this._markMenuItemLocked(newBtnUnpin, !hasLock);
            const pinIcon = newBtnUnpin.querySelector("i");
            if (pinIcon) pinIcon.className = node?.pinned ? "fas fa-thumbtack-slash" : "fas fa-thumbtack";
            const pinLabel = newBtnUnpin.querySelector("span");
            if (pinLabel) pinLabel.textContent = game.i18n.localize(node?.pinned ? "FANG.ContextMenu.UnpinNode" : "FANG.ContextMenu.PinNode");
        }

        newBtnUnpin?.addEventListener("click", async () => {
            menu.classList.add("hidden");
            if (!this._canEditGraph()) return;
            const live = this.simulation?.nodes().find(n => n.id === node.id) ?? node;
            const stored = this.graphData.nodes.find(n => n.id === node.id);
            const pin = !live.pinned;
            for (const target of [live, stored].filter(Boolean)) {
                target.pinned = pin;
                target.fx = pin ? live.x : null;
                target.fy = pin ? live.y : null;
            }
            this._draggedNodeIds?.add(node.id);   // we changed this node's position on purpose
            this.simulation?.alpha(0.3).restart();
            ui.notifications.info(`${this._getSafeNodeName(node)}: ${this._localize(pin ? "FANG.Messages.NodePinned" : "FANG.Messages.NodeUnpinned", pin ? "position held." : "position released.")}`);
            await this.saveData();
        });

        newBtnInfo?.addEventListener("click", () => {
            menu.classList.add("hidden");
            this._openLocalNodeInfo(node);
        });

        newBtnSpotlight?.addEventListener("click", () => {
            menu.classList.add("hidden");
            if (!this._canUseGraphAction("spotlightNode", node)) {
                ui.notifications.warn(game.i18n.localize("FANG.Messages.SpotlightHiddenBlocked") || "Reveal the character first before using Spotlight!");
                return;
            }
            this._onSpotlight(node);
        });

        newBtnQuests?.addEventListener("click", () => {
            menu.classList.add("hidden");
            this._onManageNodeQuests(node);
        });

        newBtnHistory?.addEventListener("click", () => {
            menu.classList.add("hidden");
            this._openHistoryDialog({ node });
        });

        newBtnEdit?.addEventListener("click", () => {
            menu.classList.add("hidden");
            this._onEditActorProfile(node);
        });

        newBtnDelete?.addEventListener("click", () => {
            menu.classList.add("hidden");
            this._confirmDeleteNode(node);
        });

        this._positionFloatingMenu(menu, mouseX, mouseY);
    }

    _confirmDeleteNode(node) {
        if (!this._canEditGraph()) return;
        const dialogTitle = game.i18n.localize("FANG.Dialogs.DeleteConfirmTitle") || "Confirm Deletion";
        const dialogContent = game.i18n.localize("FANG.Dialogs.DeleteNodeContent") || "Are you sure you want to delete this token from the graph? Your Player Lore notes will be kept safe.";

        this._openDialog({
            title: dialogTitle,
            content: `<p style="margin-bottom: 15px;">${dialogContent}</p>`,
            buttons: {
                yes: {
                    icon: '<i class="fas fa-check"></i>',
                    label: game.i18n.localize("Yes"),
                    callback: async () => {
                        this.graphData.nodes = this.graphData.nodes.filter(n => n.id !== node.id);
                        this.graphData.links = this.graphData.links.filter(l => {
                            const sId = this._getLinkEndpointId(l.source);
                            const tId = this._getLinkEndpointId(l.target);
                            return sId !== node.id && tId !== node.id;
                        });

                        ui.notifications.info(game.i18n.localize("FANG.Messages.DeletedNode"));
                        this.initSimulation();
                        this.simulation.alpha(0.3).restart();
                        this._rebuildSearchMatches();
                        await this.saveData();
                    }
                },
                no: {
                    icon: '<i class="fas fa-times"></i>',
                    label: game.i18n.localize("No"),
                    className: "cancel"
                }
            },
            default: "no",
            classes: ["dialog", "fang-dialog"], width: 400
        });
    }

    async _openNodeJournal(node) {
        if (!node?.journalUuid) return;
        await this._openJournalDocument(node.journalUuid);
    }

    async _openNodeQuest(node) {
        if (!node?.questUuids?.length) return;
        const quest = node.questUuids[0];
        const opened = await this._openJournalDocument(quest.uuid);
        if (!opened && !game.user.isGM) ui.notifications.warn(game.i18n.localize("FANG.Notify.QuestJournalMissing"));
    }

    async _resolveJournalDocument(uuid) {
        if (!uuid) return null;
        const doc = await fromUuid(uuid);
        if (!doc || !["JournalEntry", "JournalEntryPage"].includes(doc.documentName)) return null;
        return doc;
    }

    async _openJournalDocument(uuid) {
        const doc = await this._resolveJournalDocument(uuid);
        if (!doc) return false;

        if (doc.documentName === "JournalEntryPage") {
            const parent = doc.parent;
            if (parent?.sheet) {
                parent.sheet.render(true, { pageId: doc.id });
                return true;
            }
            doc.sheet?.render?.(true);
            return true;
        }

        doc.sheet?.render?.(true);
        return true;
    }

    _getJournalDocumentTitle(doc) {
        if (!doc) return "Quest Journal";
        if (doc.documentName === "JournalEntryPage" && doc.parent?.name) return `${doc.parent.name}: ${doc.name}`;
        return doc.name || "Quest Journal";
    }

    _getJournalDocumentTextContent(doc, isOpen = () => true) {
        if (!doc) return "";

        if (doc.documentName === "JournalEntryPage") {
            if (doc.type === "text" && doc.text?.content && isOpen(doc)) return doc.text.content;
            return "";
        }

        const page = doc.pages?.contents?.find(p => p.type === "text" && p.text?.content && isOpen(p));
        if (page?.text?.content) return page.text.content;

        // Legacy Journal compatibility
        return doc.content || "";
    }

    _getNodeQuestsForCurrentUser(node) {
        return this._getNodeQuestsForUser(node);
    }

    async _addQuestToNode(node, uuid, { visibleToPlayers = false } = {}) {
        if (!this._canEditGraph(true) || !node || !uuid) return false;
        const doc = await fromUuid(uuid);
        if (!doc) return false;
        if (!["JournalEntry", "JournalEntryPage"].includes(doc.documentName)) return false;

        if (!node.questUuids) node.questUuids = [];
        let addedQuest = null;
        if (!node.questUuids.some(q => q.uuid === uuid)) {
            addedQuest = { uuid, name: this._getJournalDocumentTitle(doc), visibleToPlayers, status: "open" };
            node.questUuids.push(addedQuest);
        }
        this._syncQuestGiverMark(node);
        await this.saveData();
        this.ticked();
        if (addedQuest && visibleToPlayers) await this._recordQuestVisibleHistory(node, addedQuest);
        if (addedQuest) this._emitQuestChanged(node, addedQuest, "linked", "fang");
        return true;
    }

    // Rollen, die ein Verweis auf eine Quest tragen kann (gleiche Namen wie im Foundry MCP
    // und im Journal Atlas). Leer heißt: unbekannt, so wie jede Quest von vor dieser Angabe.
    static QUEST_ROLES = ["quest_giver", "target", "ally", "enemy", "contact"];
    static QUEST_STATUSES = ["rumor", "open", "active", "done", "failed"];

    /** Ein Verweis in der Form, in der er gespeichert wird; Unbekanntes fällt weg. */
    _normalizeQuestRef(q = {}) {
        const ref = {
            uuid: q.uuid,
            name: q.name || "Quest Journal",
            visibleToPlayers: q.visibleToPlayers !== false,
            status: FangApplication.QUEST_STATUSES.includes(q.status) ? q.status : "open"
        };
        if (FangApplication.QUEST_ROLES.includes(q.role)) ref.role = q.role;
        return ref;
    }

    /**
     * Das Auftraggeber-Zeichen am Knoten. Es kommt mit jeder Quest ohne Rolle oder mit der Rolle
     * Auftraggeber; ein Ziel oder ein Gegner bekommt es nicht. Es geht, wenn keine solche Quest
     * mehr bleibt. Ein Zeichen, das ohne Quest von Hand gesetzt wurde, bleibt stehen.
     */
    _syncQuestGiverMark(node, { removed = false } = {}) {
        if (!node) return;
        if (!Array.isArray(node.conditions)) node.conditions = [];
        const marks = (node.questUuids || []).some(q => !q.role || q.role === "quest_giver");
        if (marks && !node.conditions.includes("questgiver")) node.conditions.push("questgiver");
        if (!marks && removed) node.conditions = node.conditions.filter(c => c !== "questgiver");
    }

    /** Meldet eine Änderung an einer Quest an andere Module (Journal Atlas). Nur auf diesem Client. */
    _emitQuestChanged(node, quest, change, origin = "fang") {
        try {
            Hooks.callAll("fang.questChanged", this, {
                node: foundry.utils.deepClone(node),
                quest: foundry.utils.deepClone(quest),
                change,
                origin
            });
        } catch (err) {
            console.error("FANG | fang.questChanged failed.", err);
        }
    }

    async _onManageNodeQuests(node) {
        const escapeHtml = foundry.utils.escapeHTML ?? ((value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        }[char])));
        const localize = (key, fallback) => {
            const value = game.i18n.localize(key);
            return value && value !== key ? value : fallback;
        };
        const canEdit = game.user.isGM && this._canEditGraph(true);
        const quests = canEdit ? (Array.isArray(node.questUuids) ? node.questUuids : []) : this._getNodeQuestsForCurrentUser(node);
        const journalOptions = game.journal.contents
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(j => `<option value="${escapeHtml(j.uuid)}" data-search="${escapeHtml(j.name.toLowerCase())}">${escapeHtml(j.name)}</option>`)
            .join("");
        const emptyText = canEdit
            ? localize("FANG.Dialogs.QuestLogHint", "Visible to players as a Questgiver mark. Drop Journal here.")
            : localize("FANG.Dialogs.SelectQuestContent", "Choose a Quest Journal to open:");
        const rows = quests.length
            ? quests.map((quest, index) => `
                <li class="fang-quest-manager-row" data-index="${index}" data-uuid="${escapeHtml(quest.uuid)}">
                    <span class="fang-quest-title"><i class="fas fa-scroll"></i> ${escapeHtml(quest.name || "Quest Journal")}</span>
                    <div class="fang-quest-manager-actions">
                        ${game.user.isGM && quest.role ? `<span class="fang-quest-role" title="${localize("FANG.QuestRole.Label", "Role in the quest")}">${escapeHtml(localize(`FANG.QuestRole.${quest.role}`, quest.role))}</span>` : ""}
                        ${game.user.isGM ? `<span class="fang-quest-visibility ${quest.visibleToPlayers === false ? "is-hidden" : "is-visible"}">${quest.visibleToPlayers === false ? localize("FANG.Dialogs.QuestHiddenFromPlayers", "Hidden from players") : localize("FANG.Dialogs.QuestVisibleToPlayers", "Visible to players")}</span>` : ""}
                        ${canEdit ? `<select class="fang-quest-status" title="${localize("FANG.QuestStatus.Label", "Quest status")}">
                            ${FangApplication.QUEST_STATUSES.map(status => `<option value="${status}" ${String(quest.status || "open") === status ? "selected" : ""}>${localize(`FANG.QuestStatus.${status}`, status)}</option>`).join("")}
                        </select>` : ""}
                        <button type="button" class="fang-icon-btn fang-quest-open" title="${localize("FANG.ContextMenu.OpenQuest", "Open Quest Log")}" data-tooltip="${localize("FANG.ContextMenu.OpenQuest", "Open Quest Log")}"><i class="fas fa-book-open"></i></button>
                        <button type="button" class="fang-icon-btn fang-quest-spotlight" title="${localize("FANG.ContextMenu.Spotlight", "Spotlight for Everyone")}" data-tooltip="${localize("FANG.ContextMenu.Spotlight", "Spotlight for Everyone")}"><i class="fas fa-compass"></i></button>
                        ${canEdit ? `<button type="button" class="fang-icon-btn fang-quest-toggle-visibility" title="${quest.visibleToPlayers === false ? localize("FANG.Dialogs.QuestMakeVisible", "Reveal") : localize("FANG.Dialogs.QuestMakeHidden", "Hide")}" data-tooltip="${quest.visibleToPlayers === false ? localize("FANG.Dialogs.QuestMakeVisible", "Reveal") : localize("FANG.Dialogs.QuestMakeHidden", "Hide")}"><i class="fas ${quest.visibleToPlayers === false ? "fa-eye" : "fa-eye-slash"}"></i></button>` : ""}
                        ${canEdit ? `<button type="button" class="fang-icon-btn danger fang-quest-remove" title="${localize("FANG.UI.Delete", "Delete")}" data-tooltip="${localize("FANG.UI.Delete", "Delete")}"><i class="fas fa-trash"></i></button>` : ""}
                    </div>
                </li>`)
                .join("")
            : `<li class="fang-quest-manager-empty">${escapeHtml(emptyText)}</li>`;
        const addQuestForm = canEdit
            ? `<div class="fang-quest-add">
                    <div class="fang-quest-add-heading">
                        <i class="fas fa-link"></i>
                        <span>${localize("FANG.Dialogs.QuestAttachTitle", "Attach another quest journal")}</span>
                    </div>
                    <div class="fang-quest-drop-zone" data-drop-zone="quest">
                        <i class="fas fa-file-import"></i>
                        <strong>${localize("FANG.Dialogs.QuestDropTitle", "Drop Journal here")}</strong>
                        <span>${localize("FANG.Dialogs.QuestDropHint", "Drop a Journal here to add it as a hidden quest.")}</span>
                    </div>
                    <div class="fang-quest-add-picker">
                        <label for="fang-quest-add-select">${localize("FANG.Dialogs.QuestPickerTitle", "Or choose from journal list")}</label>
                        <input type="search" id="fang-quest-search" placeholder="${localize("FANG.Dialogs.QuestSearchPlaceholder", "Search quest journals...")}">
                        <select id="fang-quest-add-select">
                            <option value="">-- ${localize("FANG.Dialogs.SelectQuestContent", "Choose a Quest Journal to open:")} --</option>
                            ${journalOptions}
                        </select>
                        <label class="fang-editor-check">
                            <input type="checkbox" id="fang-quest-add-visible">
                            ${localize("FANG.Dialogs.QuestVisibleToPlayers", "Visible to players")}
                        </label>
                        <button type="button" id="fang-quest-add-btn" class="btn action-btn"><i class="fas fa-link"></i> ${localize("FANG.Dialogs.QuestLogAddBtn", "Add Quest Journal")}</button>
                    </div>
                    <p class="hint">${localize("FANG.Dialogs.QuestAddHiddenHint", "New quests are hidden from players until you reveal them.")}</p>
                </div>`
            : "";

        const panelHost = this.element?.querySelector(".fang-app-container") || this.element;
        panelHost?.querySelector(".fang-quest-canvas-panel")?.remove();
        const panel = document.createElement("div");
        panel.className = "fang-quest-canvas-panel";
        panel.innerHTML = `
            <div class="fang-quest-canvas-card">
                <header class="fang-quest-canvas-header">
                    <h3><i class="fas fa-scroll"></i> ${localize("FANG.UI.Quests", "Quests")}: ${escapeHtml(this._getSafeNodeName(node))}</h3>
                    <button type="button" class="fang-quest-canvas-close" title="${localize("FANG.UI.ClosePanel", "Close")}"><i class="fas fa-times"></i></button>
                </header>
                <div class="fang-quest-manager">
                    <div class="fang-quest-section-title">
                        <i class="fas fa-scroll"></i>
                        <span>${localize("FANG.Dialogs.QuestLinkedTitle", "Linked quests")}</span>
                    </div>
                    <ul>${rows}</ul>
                    ${addQuestForm}
                </div>
            </div>`;
        panelHost?.appendChild(panel);

        const refreshPanel = () => {
            panel.remove();
            this._onManageNodeQuests(node);
        };

        panel.querySelector(".fang-quest-canvas-close")?.addEventListener("click", () => panel.remove());
        panel.querySelectorAll(".fang-quest-manager-row").forEach(row => {
            row.addEventListener("click", async (event) => {
                if (event.target.closest("button, select, input")) return;
                if (row.dataset?.uuid) await this._onQuestSpotlight(row.dataset.uuid, { broadcast: false });
            });
        });
        panel.querySelectorAll(".fang-quest-open").forEach(button => {
            button.addEventListener("click", async (event) => {
                const row = event.currentTarget.closest(".fang-quest-manager-row");
                const opened = row?.dataset?.uuid ? await this._openJournalDocument(row.dataset.uuid) : false;
                if (!opened) ui.notifications.warn(game.i18n.localize("FANG.Notify.QuestJournalMissing"));
            });
        });
        panel.querySelectorAll(".fang-quest-spotlight").forEach(button => {
            button.addEventListener("click", async (event) => {
                const row = event.currentTarget.closest(".fang-quest-manager-row");
                if (row?.dataset?.uuid) await this._onQuestSpotlight(row.dataset.uuid, { broadcast: true });
            });
        });
        panel.querySelectorAll(".fang-quest-toggle-visibility").forEach(button => {
            button.addEventListener("click", async (event) => {
                if (!canEdit) return;
                const row = event.currentTarget.closest(".fang-quest-manager-row");
                const index = Number(row?.dataset?.index);
                if (!Number.isInteger(index) || !node.questUuids?.[index]) return;
                const wasVisible = node.questUuids[index].visibleToPlayers !== false;
                node.questUuids[index].visibleToPlayers = node.questUuids[index].visibleToPlayers === false;
                await this.saveData();
                if (!wasVisible && node.questUuids[index].visibleToPlayers !== false) {
                    await this._recordQuestVisibleHistory(node, node.questUuids[index]);
                }
                this._emitQuestChanged(node, node.questUuids[index], "updated", "fang");
                refreshPanel();
            });
        });
        panel.querySelectorAll(".fang-quest-status").forEach(selectEl => {
            selectEl.addEventListener("change", async (event) => {
                if (!canEdit) return;
                const row = event.currentTarget.closest(".fang-quest-manager-row");
                const index = Number(row?.dataset?.index);
                if (!Number.isInteger(index) || !node.questUuids?.[index]) return;
                node.questUuids[index].status = event.currentTarget.value || "open";
                await this.saveData();
                this._emitQuestChanged(node, node.questUuids[index], "updated", "fang");
                refreshPanel();
            });
        });
        panel.querySelectorAll(".fang-quest-remove").forEach(button => {
            button.addEventListener("click", async (event) => {
                if (!canEdit) return;
                const row = event.currentTarget.closest(".fang-quest-manager-row");
                const index = Number(row?.dataset?.index);
                if (!Number.isInteger(index) || !node.questUuids?.[index]) return;
                const [removedQuest] = node.questUuids.splice(index, 1);
                this._syncQuestGiverMark(node, { removed: true });
                await this.saveData();
                this.ticked();
                this._emitQuestChanged(node, removedQuest, "unlinked", "fang");
                refreshPanel();
            });
        });

        const search = panel.querySelector("#fang-quest-search");
        const select = panel.querySelector("#fang-quest-add-select");
        search?.addEventListener("input", (event) => {
            const query = String(event.currentTarget.value || "").toLowerCase().trim();
            select?.querySelectorAll("option").forEach(option => {
                if (!option.value) return;
                option.hidden = query && !String(option.dataset.search || "").includes(query);
            });
        });

        const dropZone = panel.querySelector(".fang-quest-drop-zone");
        dropZone?.addEventListener("dragover", (event) => {
            event.preventDefault();
            event.currentTarget.classList.add("drag-over");
        });
        dropZone?.addEventListener("dragleave", (event) => event.currentTarget.classList.remove("drag-over"));
        dropZone?.addEventListener("drop", async (event) => {
            event.preventDefault();
            event.currentTarget.classList.remove("drag-over");
            let data;
            try {
                data = JSON.parse(event.dataTransfer.getData("text/plain"));
            } catch (err) {
                return;
            }
            if (!["JournalEntry", "JournalEntryPage"].includes(data?.type) || !data.uuid) return;
            if (await this._addQuestToNode(node, data.uuid, { visibleToPlayers: false })) refreshPanel();
        });

        panel.querySelector("#fang-quest-add-btn")?.addEventListener("click", async () => {
            if (!canEdit) return;
            const uuid = select?.value;
            if (!uuid) return;
            const visibleToPlayers = !!panel.querySelector("#fang-quest-add-visible")?.checked;
            if (await this._addQuestToNode(node, uuid, { visibleToPlayers })) refreshPanel();
        });
    }

    async _onEditActorProfile(node) {
        if (!this._canEditGraph()) return;
        if (!(await this._extensionsAllowEdit({ type: "node", id: node.id, name: this._getSafeNodeName(node) }))) return;
        const isGM = game.user.isGM;
        const escapeHtml = foundry.utils.escapeHTML ?? ((value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        }[char])));
        const localize = (key, fallback) => {
            const value = game.i18n.localize(key);
            return value && value !== key ? value : fallback;
        };
        const conditions = new Set(node.conditions || []);
        const conditionGrid = `
                    <div class="fang-condition-grid">
                        <label><input type="checkbox" data-condition="deceased" ${conditions.has("deceased") ? "checked" : ""}> ${localize("FANG.Dialogs.ConditionDeceased", "Deceased")}</label>
                        <label><input type="checkbox" data-condition="missing" ${conditions.has("missing") ? "checked" : ""}> ${localize("FANG.Dialogs.ConditionMissing", "Missing")}</label>
                        <label><input type="checkbox" data-condition="captured" ${conditions.has("captured") ? "checked" : ""}> ${localize("FANG.Dialogs.ConditionCaptured", "Captured")}</label>
                        <label><input type="checkbox" data-condition="questgiver" ${conditions.has("questgiver") ? "checked" : ""}> ${localize("FANG.Dialogs.ConditionQuestgiver", "Quest Giver")}</label>
                    </div>`;
        const openPlayerLorePage = async ({ createIfMissing = false, button = null } = {}) => {
            const entry = await this.getJournalEntry();
            if (!entry) return;
            if (node.playerLorePageId) {
                const page = entry.pages.get(node.playerLorePageId);
                if (page) {
                    entry.sheet.render(true, { pageId: node.playerLorePageId });
                    return;
                }
                node.playerLorePageId = null;
                await this.saveData();
                button?.remove?.();
            }
            if (!createIfMissing) {
                ui.notifications.warn(localize("FANG.Messages.PlayerLoreMissing", "A GM needs to create the player notes journal first."));
                return;
            }
            if (!game.user.isGM) {
                ui.notifications.warn(localize("FANG.Messages.PlayerLoreCreateGMOnly", "Only a GM can create the initial player notes journal."));
                return;
            }
            const newPage = await JournalEntryPage.create({
                // Players see the page in the journal, so its name is the one they know.
                name: "Lore: " + ((node.hidden || node.gmOnly) ? (node.displayName || game.i18n.localize("FANG.Dropdowns.Unknown")) : (node.name || "Unknown")),
                type: "text",
                text: { content: node.lore ? "<p>" + node.lore.replace(/\n/g, "<br>") + "</p>" : "" },
                ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER }
            }, { parent: entry });
            node.playerLorePageId = newPage.id;
            node.lore = "";
            await this.saveData();
            entry.sheet.render(true, { pageId: newPage.id });
        };

        if (!isGM && this._isNodeHiddenForUser(node)) {
            const safeName = node.displayName || game.i18n.localize("FANG.Dropdowns.Unknown");
            const playerLoreButton = node.playerLorePageId
                ? `<button type="button" id="fang-safe-player-lore" class="btn action-btn"><i class="fas fa-book-open"></i> ${localize("FANG.Dialogs.BtnOpenPlayerJournal", "Open Player Notes Journal")}</button>`
                : "";
            const content = `
            <div class="fang-actor-editor fang-actor-editor-safe">
                <section class="fang-editor-section">
                    <h3><i class="fas fa-user-secret"></i> ${localize("FANG.ActorEditor.PlayerView", "Player View")}</h3>
                    <label>${localize("FANG.Dialogs.IdentityAlias", "Alias")}</label>
                    <input type="text" id="fang-safe-alias" value="${escapeHtml(safeName)}" readonly aria-readonly="true">
                </section>
                <section class="fang-editor-section">
                    <h3><i class="fas fa-tags"></i> ${localize("FANG.ActorEditor.Conditions", "Conditions")}</h3>
                    ${conditionGrid}
                </section>
                <section class="fang-editor-section fang-editor-notes">
                    <h3><i class="fas fa-feather"></i> ${localize("FANG.ActorEditor.PlayerNotesTitle", "Player Notes")}</h3>
                    <textarea id="fang-safe-player-notes" placeholder="${localize("FANG.Dialogs.InfoInput", "Notes")}">${escapeHtml(node.playerNotes || "")}</textarea>
                    ${playerLoreButton}
                </section>
            </div>`;

            this._openPanelEditor({
                title: localize("FANG.ActorEditor.Title", "Edit Actor"),
                content,
                editing: { type: "node", id: node.id, name: this._getSafeNodeName(node) },
                buttons: {
                    save: {
                        icon: '<i class="fas fa-save"></i>',
                        label: localize("FANG.Dialogs.BtnSave", "Save"),
                        callback: async (html) => {
                            const newConditions = [];
                            html.find("[data-condition]").each((_, el) => {
                                if (el.checked) newConditions.push(el.dataset.condition);
                            });
                            // The alias is the GM's choice of what players call a hidden
                            // character; a player only reads it here.
                            node.playerNotes = html.find("#fang-safe-player-notes").val().trim();
                            node.conditions = newConditions;
                            this.ticked();
                            this._rebuildSearchMatches();
                            await this.saveData();
                        }
                    },
                    cancel: {
                        icon: '<i class="fas fa-times"></i>',
                        label: localize("FANG.Dialogs.BtnCancel", "Cancel")
                    }
                },
                default: "save",
                render: (html) => {
                    html.find("#fang-safe-player-lore").on("click", async (event) => openPlayerLorePage({ createIfMissing: false, button: event.currentTarget }));
                },
            classes: ["dialog", "fang-dialog", "fang-actor-editor-dialog"], width: 620
        });
            return;
        }

        // A copy, edited by the checkboxes and the star while the dialog is open, so nothing
        // is written to the node until Save.
        // Only factions the user may see, even where the node belongs to a hidden one: listing
        // it here would tell a player exactly what the GM concealed.
        const nodeFactionIds = this._getNodeFactionIds(node);
        const factionsById = new Map((this.graphData.factions || []).map(f => this._normalizeFaction(f)).map(f => [f.id, f]));
        const offeneFraktionen = fangView.editableFactionIds(nodeFactionIds, factionsById, game.user);
        const factionOptions = Array.from(factionsById.values())
            .filter(f => this._isFactionVisibleToCurrentUser(f))
            .map(f => {
                const dabei = offeneFraktionen.includes(f.id);
                const istPrimaer = offeneFraktionen[0] === f.id;
                return `<li class="fang-faction-pick${dabei ? " is-on" : ""}" data-faction-id="${escapeHtml(f.id)}">
                    <label class="fang-editor-check">
                        <input type="checkbox" class="fang-faction-check" ${dabei ? "checked" : ""}>
                        <span class="fang-faction-swatch" style="background:${escapeHtml(f.color || "#d4af37")}"></span>
                        <span class="fang-faction-name">${escapeHtml(f.name)}</span>
                    </label>
                    <button type="button" class="fang-faction-primary${istPrimaer ? " is-primary" : ""}"
                        title="${escapeHtml(localize("FANG.Dialogs.FactionPrimaryHint", "Decides where this character sits while grouping is on"))}"
                        aria-label="${escapeHtml(localize("FANG.Dialogs.FactionPrimary", "Primary faction"))}"
                        aria-pressed="${istPrimaer ? "true" : "false"}">
                        <i class="${istPrimaer ? "fas" : "far"} fa-star" aria-hidden="true"></i>
                    </button>
                </li>`;
            })
            .join("");

        const gmJournalLabel = node.journalUuid ? localize("FANG.ContextMenu.OpenJournal", "Open GM Journal") : "GM Journal";
        const playerLoreLabel = node.playerLorePageId
            ? localize("FANG.Dialogs.BtnOpenPlayerJournal", "Open Player Notes Journal")
            : localize("FANG.Dialogs.BtnConvertPlayerJournal", "Convert & Open in Player Journal");
        const playerViewSection = isGM ? `
                <section class="fang-editor-section fang-editor-gm">
                    <h3><i class="fas fa-user-secret"></i> ${localize("FANG.ActorEditor.PlayerViewGMSettings", "GM Settings for Player View")}</h3>
                    <label class="fang-editor-check"><input type="checkbox" id="fang-profile-hidden" ${node.hidden ? "checked" : ""}> ${localize("FANG.Dialogs.IdentityHidden", "Hidden for Players")}</label>
                    <label class="fang-editor-check"><input type="checkbox" id="fang-profile-gm-only" ${node.gmOnly ? "checked" : ""}> ${localize("FANG.Dialogs.IdentityGMOnly", "GM only - hide completely")}</label>
                    <label class="fang-editor-check"><input type="checkbox" id="fang-profile-hidden-quests" ${node.showHiddenQuestsToPlayers !== false ? "checked" : ""}> ${localize("FANG.Dialogs.HiddenQuestsVisible", "Show quests while hidden")}</label>
                    <label>${localize("FANG.Dialogs.IdentityAlias", "Alias")}</label>
                    <input type="text" id="fang-profile-alias" value="${escapeHtml(node.displayName || "")}" placeholder="???">
                    <button type="button" id="fang-profile-player-lore" class="btn action-btn"><i class="fas fa-book-open"></i> ${playerLoreLabel}</button>
                </section>` : "";
        // Delete lives in the footer (bottom-left, danger) now, not here — a destructive
        // action does not belong in the middle of the form next to Save. Only the
        // navigational actions (open journal, replace placeholder) stay in the body, and
        // the section is omitted entirely when there are none.
        const bodyActions = [
            node.journalUuid ? `<button type="button" id="fang-profile-gm-journal" class="btn action-btn fang-btn-block"><i class="fas fa-book"></i> ${gmJournalLabel}</button>` : "",
            node.isPlaceholder ? `<button type="button" id="fang-profile-replace" class="btn action-btn fang-btn-block"><i class="fas fa-random"></i> ${localize("FANG.ContextMenu.ReplacePlaceholder", "Replace with Actor")}</button>` : ""
        ].filter(Boolean).join("");
        const anzahlVerbindungen = (this.graphData.links || []).filter(link => {
            const q = this._getLinkEndpointId(link.source), z = this._getLinkEndpointId(link.target);
            return (q === node.id || z === node.id) && this._canUserSeeLink(link);
        }).length;
        const actionSection = (isGM && bodyActions) ? `
                <section class="fang-editor-actions">${bodyActions}</section>` : "";

        const content = `
            <div class="fang-actor-editor">
                <section class="fang-editor-section fang-editor-profile">
                    <h3><i class="fas fa-id-card"></i> ${localize("FANG.ActorEditor.Profile", "Profile")}</h3>
                    <label>${localize("FANG.Dialogs.IdentityName", "Displayed Name")}</label>
                    <input type="text" id="fang-profile-name" value="${escapeHtml(node.name || "")}">
                    <label>${localize("FANG.Dialogs.RoleInput", "Role")}</label>
                    <input type="text" id="fang-profile-role" value="${escapeHtml(node.role || "")}">
                    ${factionOptions ? `<label>${localize("FANG.Dialogs.FactionInput", "Faction")}</label>
                    <ul id="fang-profile-factions" class="fang-faction-picks">${factionOptions}</ul>` : ""}
                    ${factionOptions ? `<p class="fang-hint">${localize("FANG.Dialogs.FactionMultiHint", "A character can belong to several factions. The starred one decides where they sit while grouping is on.")}</p>` : ""}
                    <label>${node.placeholderType === "item" ? localize("FANG.Zones.ItemLiesIn", "Lies in") : localize("FANG.Zones.Zone", "Place")}</label>
                    <div id="fang-profile-zone-picker"></div>
                    <div id="fang-actor-location-extension"></div>
                </section>
                ${playerViewSection}
                <section class="fang-editor-section fang-editor-conditions">
                    <h3><i class="fas fa-tags"></i> ${localize("FANG.ActorEditor.Conditions", "Conditions")}</h3>
                    ${conditionGrid}
                </section>
                <section class="fang-editor-section fang-editor-image">
                    <h3><i class="fas fa-crop-simple"></i> ${localize("FANG.ActorEditor.Image", "Picture in the node")}</h3>
                    ${this._getNodeActor(node) ? `
                    <label for="fang-profile-img-source">${localize("FANG.ActorEditor.ImageSource", "Picture")}</label>
                    <select id="fang-profile-img-source">
                        <option value="" ${!node.imageSource ? "selected" : ""}>${escapeHtml(localize("FANG.ActorEditor.ImageSourceDefault", "As in the settings ({choice})").replace("{choice}", localize(game.settings.get("fang", "nodeImageSource") === "portrait" ? "FANG.Settings.NodeImageSource.Choices.Portrait" : "FANG.Settings.NodeImageSource.Choices.Token", "")))}</option>
                        <option value="token" ${node.imageSource === "token" ? "selected" : ""}>${localize("FANG.Settings.NodeImageSource.Choices.Token", "Token")}</option>
                        <option value="portrait" ${node.imageSource === "portrait" ? "selected" : ""}>${localize("FANG.Settings.NodeImageSource.Choices.Portrait", "Portrait")}</option>
                    </select>` : ""}
                    <div class="fang-node-crop">
                        <div class="fang-zone-crop-frame is-round fang-node-crop-frame" tabindex="0" aria-label="${escapeHtml(localize("FANG.Zones.CropLabel", "Part of the picture shown"))}"></div>
                        <div class="fang-node-crop-side">
                            <input type="range" class="fang-node-crop-zoom" min="1" max="5" step="0.05" aria-label="${escapeHtml(localize("FANG.Zones.CropZoom", "Zoom"))}">
                            <button type="button" class="fang-node-crop-auto"><i class="fas fa-wand-magic-sparkles" aria-hidden="true"></i> ${localize("FANG.ActorEditor.ImageAuto", "Automatic")}</button>
                        </div>
                    </div>
                    <p class="fang-hint">${localize("FANG.Zones.CropHint", "Drag the picture to move it, scroll or use the slider to zoom.")}</p>
                    <div class="fang-node-ring-row">
                        <label for="fang-profile-ring">${localize("FANG.ActorEditor.Ring", "Ring")}</label>
                        <select id="fang-profile-ring">
                            <option value="" ${!node.ring ? "selected" : ""}>${escapeHtml(localize("FANG.ActorEditor.ImageSourceDefault", "As in the settings ({choice})").replace("{choice}", game.settings.get("fang", "nodeRing") ? localize("FANG.ActorEditor.RingOn", "On") : localize("FANG.ActorEditor.RingOff", "Off")))}</option>
                            <option value="on" ${node.ring === "on" ? "selected" : ""}>${localize("FANG.ActorEditor.RingOn", "On")}</option>
                            <option value="off" ${node.ring === "off" ? "selected" : ""}>${localize("FANG.ActorEditor.RingOff", "Off")}</option>
                        </select>
                        <input type="color" id="fang-profile-ring-color" value="${escapeHtml(node.ringColor || game.settings.get("fang", "nodeRingColor")?.css || game.settings.get("fang", "nodeRingColor") || "#7a7a7a")}" data-tooltip="${escapeHtml(localize("FANG.ActorEditor.RingColor", "Colour"))}" aria-label="${escapeHtml(localize("FANG.ActorEditor.RingColor", "Colour"))}">
                        <button type="button" class="fang-node-ring-reset" data-tooltip="${escapeHtml(localize("FANG.ActorEditor.RingColorReset", "Default colour"))}" aria-label="${escapeHtml(localize("FANG.ActorEditor.RingColorReset", "Default colour"))}"><i class="fas fa-rotate-left" aria-hidden="true"></i></button>
                    </div>
                    <div class="fang-node-ring-row fang-node-bg-row">
                        <label for="fang-profile-bg">${localize("FANG.ActorEditor.Background", "Background")}</label>
                        <select id="fang-profile-bg">
                            <option value="" ${!node.bg ? "selected" : ""}>${escapeHtml(localize("FANG.ActorEditor.ImageSourceDefault", "As in the settings ({choice})").replace("{choice}", localize(`FANG.Settings.NodeBackground.Choices.${({ gradient: "Gradient", white: "White", faction: "Faction", color: "Color", none: "None" })[game.settings.get("fang", "nodeBackground")] ?? "Gradient"}`, "")))}</option>
                            <option value="own" ${node.bg && node.bg !== "none" ? "selected" : ""}>${localize("FANG.ActorEditor.BackgroundOwn", "Own colour")}</option>
                            <option value="none" ${node.bg === "none" ? "selected" : ""}>${localize("FANG.ActorEditor.BackgroundNone", "No background")}</option>
                        </select>
                        <input type="color" id="fang-profile-bg-color" value="${escapeHtml(node.bg && node.bg !== "none" ? node.bg : "#fbf8f1")}" data-tooltip="${escapeHtml(localize("FANG.ActorEditor.BackgroundOwn", "Own colour"))}" aria-label="${escapeHtml(localize("FANG.ActorEditor.BackgroundOwn", "Own colour"))}">
                    </div>
                </section>
                <section class="fang-editor-section fang-editor-notes">
                    <h3><i class="fas fa-feather"></i> ${localize("FANG.ActorEditor.Notes", "Notes")}</h3>
                    <textarea id="fang-profile-lore" placeholder="${localize("FANG.Dialogs.InfoInput", "Notes")}">${escapeHtml(node.lore || "")}</textarea>
                </section>
                <section class="fang-editor-actions">
                    <button type="button" id="fang-profile-connections" class="btn action-btn fang-btn-block"><i class="fas fa-link" aria-hidden="true"></i> ${localize("FANG.Dialogs.ConnectionsButton", "Connections")} (${anzahlVerbindungen})</button>
                </section>
                ${actionSection}
            </div>`;

        // The list the dialog works on. Order carries the meaning: the first entry is the
        // primary faction, so the star does not need a field of its own.
        let gewaehlteFraktionen = [...offeneFraktionen];

        await this._openPanelEditor({
            title: localize("FANG.ActorEditor.Title", "Edit Actor"),
            content,
            editing: { type: "node", id: node.id, name: this._getSafeNodeName(node) },
            buttons: {
                save: {
                    icon: '<i class="fas fa-save"></i>',
                    label: localize("FANG.Dialogs.BtnSave", "Save"),
                    callback: async (html) => {
                        const wasHidden = !!node.hidden;
                        const previousAlias = node.displayName || "";
                        const previousFactionId = node.factionId || null;
                        const previousShowHiddenQuests = node.showHiddenQuestsToPlayers !== false;
                        const newName = html.find("#fang-profile-name").val().trim();
                        const newRole = html.find("#fang-profile-role").val().trim();
                        // Factions that the current user cannot see were never offered, so they
                        // survive untouched, a hidden primary one in first place: a player
                        // pressing Save may neither drop a GM-only membership nor move the
                        // GM's grouping.
                        const aktuelleFraktionen = new Map((this.graphData.factions || []).map(x => this._normalizeFaction(x)).map(x => [x.id, x]));
                        const newFactionIds = fangView.mergeFactionChoice(this._getNodeFactionIds(node), gewaehlteFraktionen, aktuelleFraktionen, game.user);
                        const newZoneId = this._profileZonePicker?.value ?? node.zoneId;
                        const newAlias = isGM ? html.find("#fang-profile-alias").val().trim() : node.displayName;
                        const newLore = html.find("#fang-profile-lore").val().trim();
                        const newConditions = [];
                        html.find("[data-condition]").each((_, el) => {
                            if (el.checked) newConditions.push(el.dataset.condition);
                        });

                        if (newName) node.name = newName;
                        node.role = newRole || null;
                        this._setNodeFactionIds(node, newFactionIds);
                        node.zoneId = newZoneId || null;
                        if (isGM) {
                            node.hidden = html.find("#fang-profile-hidden").is(":checked");
                            node.gmOnly = html.find("#fang-profile-gm-only").is(":checked");
                            if (node.gmOnly) node.hidden = true;
                            node.secretKind = node.gmOnly ? "secret" : (node.secretKind || "");
                            node.displayName = newAlias;
                            node.showHiddenQuestsToPlayers = html.find("#fang-profile-hidden-quests").is(":checked");
                        }
                        node.lore = newLore || null;
                        node.conditions = newConditions;
                        // Picture: token or portrait, and the cut of it. A cut is kept with the
                        // picture it was set on, so a new token starts from the automatic cut.
                        const imageBefore = this._getNodeImageSource(node);
                        const pickedSource = html.find("#fang-profile-img-source").val();
                        if (pickedSource !== undefined) node.imageSource = pickedSource || null;
                        node.imgView = this._profileImageCut?.() ?? node.imgView ?? null;
                        if (!node.imgView) delete node.imgView;
                        if (!node.imageSource) delete node.imageSource;
                        // The ring: the world's choice unless this character has its own, and a
                        // colour of its own only when one was picked here.
                        const pickedRing = html.find("#fang-profile-ring").val();
                        node.ring = pickedRing === "on" || pickedRing === "off" ? pickedRing : null;
                        node.ringColor = this._profileRingColor?.() ?? node.ringColor ?? null;
                        if (!node.ring) delete node.ring;
                        if (!node.ringColor) delete node.ringColor;
                        // The ground: the world's unless this character has none or a colour of its own.
                        const pickedGround = html.find("#fang-profile-bg").val();
                        node.bg = pickedGround === "none" ? "none" : (pickedGround === "own" ? html.find("#fang-profile-bg-color").val() : null);
                        if (!node.bg) delete node.bg;
                        if (this._getNodeImageSource(node) !== imageBefore) this._reloadNodeImage(node);
                        // An add-on reads its own field from the form and writes it onto the
                        // node here, the same moment every other field is taken from the form.
                        Hooks.callAll("fang.actorEditorSaving", this, node, html);

                        this.ticked();
                        this._rebuildSearchMatches();
                        await this.saveData();
                        if (isGM && wasHidden && !node.hidden) {
                            await this._recordIdentityRevealedHistory(node, previousAlias);
                        }
                        if (isGM && previousFactionId !== node.factionId && node.factionId) {
                            const faction = this.graphData.factions.find(f => f.id === node.factionId);
                            await this._recordFactionAssignedHistory(node, faction);
                        }
                        if (isGM && !previousShowHiddenQuests && node.showHiddenQuestsToPlayers !== false) {
                            for (const quest of node.questUuids || []) {
                                await this._recordQuestVisibleHistory(node, quest);
                            }
                        }
                    }
                },
                cancel: {
                    icon: '<i class="fas fa-times"></i>',
                    label: localize("FANG.Dialogs.BtnCancel", "Cancel")
                },
                // Destructive action, pinned bottom-left away from Save. Only for the GM.
                ...(isGM ? {
                    delete: {
                        icon: '<i class="fas fa-trash"></i>',
                        label: localize("FANG.ContextMenu.DeleteNode", "Delete Actor"),
                        className: "danger-btn",
                        side: "left",
                        callback: () => { this._confirmDeleteNode(node); }
                    }
                } : {})
            },
            default: "save",
            render: (html, dialog) => {
                // The cut of the node's picture: the round frame shows what the graph will show,
                // dragged and zoomed like a place's picture. Untouched, it follows the automatic cut.
                {
                    const frame = html[0].querySelector(".fang-node-crop-frame");
                    const slider = html[0].querySelector(".fang-node-crop-zoom");
                    const sourceSelect = html[0].querySelector("#fang-profile-img-source");
                    let manual = node.imgView ? { ...node.imgView } : null;
                    const srcNow = () => this._getNodeImageSource({ ...node, imageSource: sourceSelect ? (sourceSelect.value || null) : node.imageSource });
                    const autoView = (src) => this._nodeImageView({ ...node, imgView: null }, src) ?? { x: 50, y: 50, zoom: 1 };
                    // Every cut is handled as a centre (v 2); an older one is turned into one the
                    // moment the picture's size is known.
                    const asCentre = (view, src) => {
                        if (view.v === 2) return view;
                        const info = this._imageInfo(src);
                        if (!info) return view;
                        const r = this._imageSourceRect(view, info.w, info.h);
                        return { x: (r.sx + r.side / 2) / info.w * 100, y: (r.sy + r.side / 2) / info.h * 100, zoom: view.zoom, v: 2 };
                    };
                    const viewNow = () => {
                        const src = srcNow();
                        const view = manual && manual.src === src ? { ...this._normalizeImageView(manual), v: manual.v } : autoView(src);
                        return asCentre(view, src);
                    };
                    const paint = () => {
                        const src = srcNow();
                        const view = viewNow();
                        const info = this._imageInfo(src);
                        if (info && view.v === 2) {
                            // Drawn with the very rectangle the graph uses, so what is seen here is what it shows.
                            const r = this._imageSourceRect(view, info.w, info.h);
                            const scale = (frame.clientWidth || 120) / r.side;
                            frame.innerHTML = `<img src="${escapeHtml(src)}" alt="" draggable="false" style="position:absolute; left:${-r.sx * scale}px; top:${-r.sy * scale}px; width:${info.w * scale}px; height:${info.h * scale}px; max-width:none; border:0; pointer-events:none;">`;
                        } else {
                            frame.innerHTML = this.zoneImageHtml({ imgView: view }, { src, view: "imgView" });
                        }
                        slider.value = String(view.zoom);
                    };
                    const change = (patch) => { manual = { ...viewNow(), ...patch, v: 2, src: srcNow() }; paint(); };
                    this._profileImageCut = () => (manual && manual.src === srcNow() ? { ...this._normalizeImageView(manual), v: 2, src: manual.src } : null);
                    slider.addEventListener("input", () => change({ zoom: Number(slider.value) }));
                    frame.addEventListener("wheel", (event) => {
                        event.preventDefault();
                        const zoom = viewNow().zoom;
                        change({ zoom: Math.min(5, Math.max(1, zoom * (event.deltaY < 0 ? 1.08 : 1 / 1.08))) });
                    }, { passive: false });
                    frame.addEventListener("pointerdown", (event) => {
                        event.preventDefault();
                        frame.setPointerCapture?.(event.pointerId);
                        const start = { px: event.clientX, py: event.clientY, ...viewNow() };
                        const size = frame.clientWidth || 120;
                        // One pixel dragged is one pixel of the picture as the frame shows it.
                        const info = this._imageInfo(srcNow());
                        const side = info ? Math.min(info.w, info.h) / start.zoom : null;
                        const perPxX = info ? side / size / info.w * 100 : 100 / (size * start.zoom);
                        const perPxY = info ? side / size / info.h * 100 : 100 / (size * start.zoom);
                        const move = (e) => change({
                            x: Math.min(100, Math.max(0, start.x - (e.clientX - start.px) * perPxX)),
                            y: Math.min(100, Math.max(0, start.y - (e.clientY - start.py) * perPxY))
                        });
                        const up = () => { frame.removeEventListener("pointermove", move); frame.removeEventListener("pointerup", up); };
                        frame.addEventListener("pointermove", move);
                        frame.addEventListener("pointerup", up);
                    });
                    frame.addEventListener("keydown", (event) => {
                        const step = { ArrowLeft: [-2, 0], ArrowRight: [2, 0], ArrowUp: [0, -2], ArrowDown: [0, 2] }[event.key];
                        if (!step) return;
                        event.preventDefault();
                        const v = viewNow();
                        change({ x: Math.min(100, Math.max(0, v.x + step[0])), y: Math.min(100, Math.max(0, v.y + step[1])) });
                    });
                    html[0].querySelector(".fang-node-crop-auto").addEventListener("click", () => { manual = null; paint(); });
                    // The ring, shown on the preview as the graph will draw it.
                    const ringSelect = html[0].querySelector("#fang-profile-ring");
                    const ringColor = html[0].querySelector("#fang-profile-ring-color");
                    const worldColor = () => fangNodeImageOptions.ringColor || "#7a7a7a";
                    let ownColor = node.ringColor || null;
                    const paintRing = () => {
                        const ring = this._nodeRing({ ring: ringSelect.value || null, ringColor: ownColor });
                        frame.style.borderColor = ring ? ring.color : "transparent";
                        ringColor.disabled = !ring;
                    };
                    this._profileRingColor = () => ownColor;
                    ringSelect.addEventListener("change", paintRing);
                    ringColor.addEventListener("input", () => { ownColor = ringColor.value; paintRing(); });
                    html[0].querySelector(".fang-node-ring-reset").addEventListener("click", () => { ownColor = null; ringColor.value = worldColor(); paintRing(); });
                    paintRing();
                    // The ground, shown behind the picture in the same frame.
                    const groundSelect = html[0].querySelector("#fang-profile-bg");
                    const groundColor = html[0].querySelector("#fang-profile-bg-color");
                    const paintGround = () => {
                        const choice = groundSelect.value;
                        const bg = choice === "none" ? "none" : (choice === "own" ? groundColor.value : null);
                        frame.style.background = this._nodeBackgroundCss({ ...node, bg }) || "transparent";
                        groundColor.disabled = choice !== "own";
                    };
                    groundSelect.addEventListener("change", paintGround);
                    groundColor.addEventListener("input", () => { if (groundSelect.value !== "own") groundSelect.value = "own"; paintGround(); });
                    paintGround();
                    sourceSelect?.addEventListener("change", paint);
                    // The size of a picture is looked at once; until then the frame shows it whole.
                    const src = srcNow();
                    if (!this._imageInfo(src)) setTimeout(paint, 400);
                    paint();
                }
                // Everything the faction picker needs, before the GM-only part below: a player
                // who may edit an open node gets the same list.
                const liste = html.find("#fang-profile-factions");
                const zeichneFraktionen = () => {
                    liste.find(".fang-faction-pick").each((_, el) => {
                        const id = el.dataset.factionId;
                        const dabei = gewaehlteFraktionen.includes(id);
                        const primaer = gewaehlteFraktionen[0] === id;
                        el.classList.toggle("is-on", dabei);
                        $(el).find(".fang-faction-check").prop("checked", dabei);
                        const stern = $(el).find(".fang-faction-primary");
                        stern.toggleClass("is-primary", primaer).attr("aria-pressed", primaer ? "true" : "false");
                        stern.find("i").attr("class", `${primaer ? "fas" : "far"} fa-star`);
                        // With one faction there is nothing to choose, so the star would only
                        // be a button that changes nothing.
                        stern.toggle(gewaehlteFraktionen.length > 1 && dabei);
                    });
                };

                liste.find(".fang-faction-check").on("change", (e) => {
                    const id = e.currentTarget.closest(".fang-faction-pick")?.dataset.factionId;
                    if (!id) return;
                    if (e.currentTarget.checked) {
                        if (!gewaehlteFraktionen.includes(id)) gewaehlteFraktionen.push(id);
                    } else {
                        gewaehlteFraktionen = gewaehlteFraktionen.filter(x => x !== id);
                    }
                    zeichneFraktionen();
                });

                liste.find(".fang-faction-primary").on("click", (e) => {
                    e.preventDefault();
                    const id = e.currentTarget.closest(".fang-faction-pick")?.dataset.factionId;
                    if (!id || !gewaehlteFraktionen.includes(id)) return;
                    gewaehlteFraktionen = [id, ...gewaehlteFraktionen.filter(x => x !== id)];
                    zeichneFraktionen();
                });

                zeichneFraktionen();

                this._profileZonePicker = this.renderZonePicker(html.find("#fang-profile-zone-picker")[0], { value: node.zoneId || "" });

                // An add-on that tracks locations puts its own field into
                // #fang-actor-location-extension.
                Hooks.callAll("fang.actorEditorRender", this, html, node);

                // One overlay for all editors, so this one steps aside and comes back
                // afterwards. Unsaved changes in the form are lost on the way; the window
                // is offered as a separate step for exactly that reason.
                html.find("#fang-profile-connections").on("click", async () => {
                    dialog.close();
                    await this._openNodeConnectionsWindow(node);
                    this._onEditActorProfile(node);
                });

                if (!isGM) return;
                html.find("#fang-profile-gm-journal").on("click", async () => this._openNodeJournal(node));
                html.find("#fang-profile-replace").on("click", async () => {
                    dialog.close();
                    await this._onReplacePlaceholder(node);
                });
                html.find("#fang-profile-player-lore").on("click", async (event) => openPlayerLorePage({ createIfMissing: true, button: event.currentTarget }));
            },
            classes: ["dialog", "fang-dialog", "fang-actor-editor-dialog"], width: 760
        });
    }
    _onCanvasPointerDown(event) {
        if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
        const pos = this._getCanvasPointerPosition(event);
        if (!pos) return;

        this._clearTouchLongPress();
        this._touchLongPressStart = {
            pointerId: event.pointerId,
            clientX: event.clientX,
            clientY: event.clientY,
            pos
        };

        this._touchLongPressTimer = setTimeout(() => {
            const start = this._touchLongPressStart;
            if (!start || start.pointerId !== event.pointerId) return;

            const node = this._findNodeAtCanvasPoint(start.pos.x, start.pos.y, 44);
            const linkIndex = node ? -1 : this._findLinkIndexAtCanvasPoint(start.pos.x, start.pos.y, 28);
            if (!node && linkIndex === -1) return;

            event.preventDefault();
            this._suppressNextCanvasClick = true;
            if (node) this._showContextMenu(node, start.pos.mouseX, start.pos.mouseY);
            else this._showEdgeContextMenu(linkIndex, start.pos.mouseX, start.pos.mouseY);
        }, 520);
    }

    _onCanvasPointerMove(event) {
        if (!this._touchLongPressStart || this._touchLongPressStart.pointerId !== event.pointerId) return;
        const dx = event.clientX - this._touchLongPressStart.clientX;
        const dy = event.clientY - this._touchLongPressStart.clientY;
        if (Math.sqrt(dx * dx + dy * dy) > 12) this._clearTouchLongPress();
    }

    _onCanvasPointerUp(event) {
        if (this._touchLongPressStart?.pointerId === event.pointerId) this._clearTouchLongPress();
    }

    _onCanvasPointerCancel(event) {
        if (this._touchLongPressStart?.pointerId === event.pointerId) this._clearTouchLongPress();
    }

    _clearTouchLongPress() {
        if (this._touchLongPressTimer) clearTimeout(this._touchLongPressTimer);
        this._touchLongPressTimer = null;
        this._touchLongPressStart = null;
    }

    _onCanvasRightClick(event) {
        event.preventDefault();
        if (!this.transform) return;

        // Convert mouse coordinates to canvas coordinate space
        const bounds = this.canvas.getBoundingClientRect();
        const mouseX = event.clientX - bounds.left;
        const mouseY = event.clientY - bounds.top;

        const x = this.transform.invertX(mouseX);
        const y = this.transform.invertY(mouseY);

        // Find the clicked node
        const s2 = (30 * 30); // Base radius squared
        let clickedNode = null;
        let minD2 = s2;

        for (let node of this._getVisibleNodesForUser()) {
            const dx = x - node.x;
            const dy = y - node.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < minD2) {
                clickedNode = node;
                minD2 = d2;
            }
        }

        if (clickedNode) {
            this._showContextMenu(clickedNode, mouseX, mouseY);
            return;
        }

        // If no node clicked, check for Edge click
        let clickedLinkIndex = -1;
        let minLDist = 15 / this.transform.k; // Threshold scaled by zoom

        this.graphData.links.forEach((link, idx) => {
            if (!this._canUserSeeLink(link)) return;
            const s = link.source;
            const t = link.target;
            if (!s || !t || s.x === undefined || t.x === undefined) return;

            let dist;
            const pairInfo = this._linkCounts ? this._linkCounts[link.pairKey] : null;
            const totalParams = pairInfo ? pairInfo.total : 1;

            if (totalParams === 1) {
                // Linear hit detection
                dist = this._pointToSegmentDistance({ x, y }, s, t);
            } else {
                // Curved hit detection
                const linkIndex = pairInfo.links.indexOf(idx);
                const offsetMultiplier = (totalParams % 2 === 0)
                    ? (linkIndex % 2 === 0 ? 1 : -1) * (Math.floor(linkIndex / 2) + 0.5)
                    : (linkIndex === 0 ? 0 : (linkIndex % 2 === 0 ? 1 : -1) * Math.floor((linkIndex + 1) / 2));

                const ddx = t.x - s.x;
                const ddy = t.y - s.y;
                const ddist = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
                const spreadDistance = 12 + (ddist * 0.05) + (totalParams * 4);
                const finalOffset = offsetMultiplier * spreadDistance;

                const isCanonical = this._getLinkEndpointId(link.source) < this._getLinkEndpointId(link.target);
                const cDx = isCanonical ? ddx : -ddx;
                const cDy = isCanonical ? ddy : -ddy;
                const cDist = ddist;
                const nx = -cDy / cDist;
                const ny = cDx / cDist;

                const midX = (s.x + t.x) / 2;
                const midY = (s.y + t.y) / 2;
                const ctrlX = midX + nx * finalOffset * 2;
                const ctrlY = midY + ny * finalOffset * 2;

                const numSamples = 25;
                let minDistToCurve = Infinity;
                let prevPx, prevPy;
                for (let step = 0; step <= numSamples; step++) {
                    const tVal = step / numSamples;
                    const u = 1 - tVal;
                    const px = (u * u) * s.x + 2 * u * tVal * ctrlX + (tVal * tVal) * t.x;
                    const py = (u * u) * s.y + 2 * u * tVal * ctrlY + (tVal * tVal) * t.y;

                    if (step > 0) {
                        const segDist = this._pointToSegmentDistance({ x, y }, { x: prevPx, y: prevPy }, { x: px, y: py });
                        if (segDist < minDistToCurve) minDistToCurve = segDist;
                    }
                    prevPx = px;
                    prevPy = py;
                }
                dist = minDistToCurve;
            }

            if (dist < minLDist) {
                clickedLinkIndex = idx;
                minLDist = dist;
            }
        });

        if (clickedLinkIndex !== -1) {
            this._showEdgeContextMenu(clickedLinkIndex, mouseX, mouseY);
        } else {
            // Hide menus if clicked elsewhere
            const menu = this.element.querySelector("#fang-context-menu");
            if (menu) menu.classList.add("hidden");
            const edgeMenu = this.element.querySelector("#fang-edge-context-menu");
            if (edgeMenu) edgeMenu.classList.add("hidden");

            // Local quick access: right-click on empty canvas opens search overlay.
            this._setSearchUiVisible(true, { focus: true });
        }
    }

    _onMouseMove(event) {
        if (!this.transform || this._isDragging) return;

        const rect = this.canvas.getBoundingClientRect();
        const mouseX = event.clientX - rect.left;
        const mouseY = event.clientY - rect.top;

        const x = (mouseX - this.transform.x) / this.transform.k;
        const y = (mouseY - this.transform.y) / this.transform.k;

        let hoveredNode = null;
        let minNDist = 30; // Same radius as click

        for (const node of this._getVisibleNodesForUser()) {
            const dx = x - node.x;
            const dy = y - node.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < minNDist) {
                hoveredNode = node;
                minNDist = dist;
            }
        }

        const newHoverId = hoveredNode ? hoveredNode.id : null;
        if (this._hoveredNodeId !== newHoverId) {
            this._hoveredNodeId = newHoverId;
            this.ticked(); // Trigger immediate redraw for focus effect
        }
    }

    _onMouseLeave() {
        // Both hovers have to let go here, or a faction stays highlighted after the pointer
        // has left the canvas entirely.
        const warGehovert = this._hoveredNodeId !== null || this._hoveredFactionId !== null;
        this._hoveredNodeId = null;
        this._hoveredFactionId = null;
        if (warGehovert) this.ticked();
    }

    _showEdgeContextMenu(linkIndex, mouseX, mouseY) {
        const menu = this.element.querySelector("#fang-edge-context-menu");
        if (!menu) return;

        const link = this.graphData.links[linkIndex];
        if (!link || !this._canUserSeeLink(link)) return;

        // Position menu at cursor; final clamping happens after visibility/actions are set.
        menu.style.left = `${mouseX}px`;
        menu.style.top = `${mouseY}px`;
        menu.classList.remove("hidden");

        const btnInfo = menu.querySelector("#ctxEdgeInfo");
        const btnEdit = menu.querySelector("#ctxEditConnection");
        const btnSpotlight = menu.querySelector("#ctxEdgeSpotlight");
        const btnDelete = menu.querySelector("#ctxDeleteConnection");

        const newBtnInfo = btnInfo ? btnInfo.cloneNode(true) : null;
        const newBtnEdit = btnEdit.cloneNode(true);
        const newBtnSpotlight = btnSpotlight.cloneNode(true);
        const newBtnDelete = btnDelete.cloneNode(true);

        if (btnInfo && newBtnInfo) btnInfo.parentNode.replaceChild(newBtnInfo, btnInfo);
        btnEdit.parentNode.replaceChild(newBtnEdit, btnEdit);
        btnSpotlight.parentNode.replaceChild(newBtnSpotlight, btnSpotlight);
        btnDelete.parentNode.replaceChild(newBtnDelete, btnDelete);

        const hasLock = this._canEditGraph(true);
        const hiddenEndpoint = !!(link.source?.hidden || link.target?.hidden);
        if (newBtnInfo) newBtnInfo.style.display = this._canUseGraphAction("viewLink", link) ? "block" : "none";
        // Shown either way. Hidden, the menu read as "connections cannot be edited" to the
        // second person in a row; locked-with-a-reason says what is missing instead.
        newBtnEdit.style.display = "block";
        newBtnDelete.style.display = "block";
        this._markMenuItemLocked(newBtnEdit, !hasLock);
        this._markMenuItemLocked(newBtnDelete, !hasLock);
        Hooks.callAll("fang.linkMenu", this, { link, hasLock, items: { edit: newBtnEdit, delete: newBtnDelete } });
        this._renderExtensionMenuItems(menu, "link", link);
        newBtnSpotlight.style.display = this._canUseGraphAction("spotlightLink", link) ? "block" : "none";

        if (newBtnInfo) {
            newBtnInfo.addEventListener("click", () => {
                menu.classList.add("hidden");
                if (!this._canUseGraphAction("viewLink", link)) return;
                // Nur die eigene Infokarte trägt die persönliche Notiz, nie ein Spotlight für alle.
                this.startEdgeSpotlight(this._buildEdgeSpotlightPayload(link), { notify: false, personalLink: link });
            });
        }

        // Action: Edit
        newBtnEdit.addEventListener("click", () => {
            menu.classList.add("hidden");
            if (!this._canEditGraph()) return;
            this._openEditLinkDialog(link);
        });

        // Action: Delete
        newBtnDelete.addEventListener("click", async () => {
            menu.classList.add("hidden");
            if (!this._canEditGraph()) return;
            this._confirmDeleteLink(link);
        });

        // Action: Edge Spotlight
        newBtnSpotlight.addEventListener("click", () => {
            menu.classList.add("hidden");
            if (!this._canUseGraphAction("spotlightLink", link)) return;
            this._onEdgeSpotlight(link);
        });

        this._positionFloatingMenu(menu, mouseX, mouseY);
    }

    /**
     * Entries other modules registered for this menu. Drawn fresh on every open, after
     * the built-in items, so an add-on can never displace one of them.
     */
    _renderExtensionMenuItems(menu, target, subject) {
        const list = menu?.querySelector("ul");
        if (!list) return;
        list.querySelectorAll(".ctx-ext").forEach(el => el.remove());
        const items = game.modules.get("fang")?.api?.extension?._menuItems ?? [];
        for (const def of items) {
            if (def.target !== target) continue;
            if (def.gmOnly && !game.user.isGM) continue;
            try { if (typeof def.when === "function" && !def.when(subject)) continue; } catch { continue; }
            const li = document.createElement("li");
            li.className = "ctx-item ctx-ext";
            const label = typeof def.label === "function" ? def.label(subject) : def.label;
            li.innerHTML = `<i class="fas ${this._escapeHtml(def.icon || "fa-puzzle-piece")}" aria-hidden="true"></i> ${this._escapeHtml(label ?? def.id)}`;
            li.addEventListener("click", () => { menu.classList.add("hidden"); def.onClick(subject); });
            list.appendChild(li);
        }
    }

    /**
     * Before an editor opens, every registered guard may veto or ask. Guards are async
     * so one can put a question to the person; the first "false" wins.
     */
    async _extensionsAllowEdit(editing) {
        const guards = game.modules.get("fang")?.api?.extension?._editGuards ?? [];
        for (const guard of guards) {
            try { if ((await guard(this, editing)) === false) return false; }
            catch (err) { console.warn("FANG | An edit guard failed; ignoring it.", err); }
        }
        return true;
    }

    /**
     * A menu item that exists but cannot be used right now. Hidden items taught people
     * that the function does not exist; a locked one with the reason next to it teaches
     * them what to switch on. The click still goes through _canEditGraph, which says
     * exactly why (no lock, or no permission).
     */
    _markMenuItemLocked(item, locked, reason = null) {
        if (!item) return;
        item.classList.toggle("is-locked", !!locked);
        item.setAttribute("aria-disabled", locked ? "true" : "false");
        item.querySelector(".ctx-hint")?.remove();
        if (locked) {
            const hint = document.createElement("span");
            hint.className = "ctx-hint";
            hint.textContent = reason ?? this._localize("FANG.ContextMenu.NeedsEditMode", "edit mode");
            item.appendChild(hint);
        }
    }

    /**
     * Edit one connection. Resolves with "save" when saved, null when cancelled, so a
     * caller that listed the connection can redraw its list afterwards.
     */
    async _openEditLinkDialog(link) {
        if (!link) return null;
        if (!(await this._extensionsAllowEdit({ type: "link", id: link.id, name: `${this._getSafeNodeName(this._resolveNodeReference(link.source))} / ${this._getSafeNodeName(this._resolveNodeReference(link.target))}` }))) return null;
        const title = this._localize("FANG.Dialogs.EditConnectionTitle", "Edit connection");
        const contentString = this._localize("FANG.Dialogs.EditConnectionContent", "Additional details for the connection:");
        const lblName = this._localize("FANG.Dialogs.LabelInput", "Label");
        const lblInfo = this._localize("FANG.Dialogs.InfoInput", "Notes");
        const lblDirectional = this._localize("FANG.Dialogs.DirectionalInput", "Directional (arrow)");
        const lblReverseDirection = this._localize("FANG.Dialogs.ReverseDirectionInput", "Reverse direction");
        const alleArten = (this.graphData.relationshipTypes || this._getDefaultRelationshipTypes()).map(t => this._normalizeRelationshipType(t));
        const relationshipOptions = fangView.editableRelationshipTypes(alleArten, this._getVisibleLinksForUser(),
            this._getDefaultRelationshipTypes().map(t => t.id), link.relationshipType, game.user)
            .map(t => `<option value="${this._escapeHtml(t.id)}" ${link.relationshipType === t.id ? "selected" : ""}>${this._escapeHtml(t.label)}</option>`)
            .join("");

        return this._openPanelEditor({
            title,
            editing: { type: "link", id: link.id, name: `${this._getSafeNodeName(this._resolveNodeReference(link.source))} / ${this._getSafeNodeName(this._resolveNodeReference(link.target))}` },
            content: `
                <p><strong>${this._escapeHtml(contentString)}</strong></p>
                <div class="form-group" style="margin-bottom: 10px;">
                    <div class="form-fields">
                        <input type="text" id="fang-edit-link-name" value="${this._escapeHtml(link.label || "")}" placeholder="${this._escapeHtml(lblName)}" style="width: 100%; font-family: var(--fang-font-main); padding: 5px;">
                    </div>
                </div>
                <div class="form-group" style="height: 150px;">
                    <textarea id="fang-edit-link-info" placeholder="${this._escapeHtml(lblInfo)}" style="width: 100%; height: 100%; resize: none; font-family: var(--fang-font-main); padding: 5px;">${this._escapeHtml(link.info || "")}</textarea>
                </div>
                <div class="form-group" style="margin-top: 10px;">
                    <label for="fang-edit-link-type">${this._escapeHtml(this._localize("FANG.RelationshipTypes.Label", "Relationship type"))}</label>
                    <select id="fang-edit-link-type" style="width: 100%;">
                        <option value="">-- ${this._escapeHtml(this._localize("FANG.RelationshipTypes.Default", "Default"))} --</option>
                        ${relationshipOptions}
                    </select>
                </div>
                ${game.user.isGM ? `<div class="form-group" style="display: flex; align-items: center; justify-content: space-between; margin-top: 8px;">
                    <label for="fang-edit-link-gm-only" style="cursor: pointer;">${this._escapeHtml(this._localize("FANG.Dialogs.IdentityGMOnly", "GM only - hide completely"))}</label>
                    <input type="checkbox" id="fang-edit-link-gm-only" ${link.gmOnly ? "checked" : ""} style="width: auto; margin: 0; cursor: pointer;">
                </div>` : ""}
                <div class="form-group" style="display: flex; align-items: center; justify-content: space-between; margin-top: 10px;">
                    <label for="fang-edit-link-directional" style="cursor: pointer;">${this._escapeHtml(lblDirectional)}</label>
                    <input type="checkbox" id="fang-edit-link-directional" ${link.directional ? "checked" : ""} style="width: auto; margin: 0; cursor: pointer;">
                </div>
                <div class="form-group" style="display: flex; align-items: center; justify-content: space-between; margin-top: 8px;">
                    <label for="fang-edit-link-reverse" style="cursor: pointer;">${this._escapeHtml(lblReverseDirection)}</label>
                    <input type="checkbox" id="fang-edit-link-reverse" style="width: auto; margin: 0; cursor: pointer;">
                </div>
            `,
            buttons: {
                save: {
                    icon: '<i class="fas fa-save"></i>',
                    label: this._localize("FANG.Dialogs.BtnSave", "Save"),
                    callback: async (html) => {
                        const newLabel = html.find("#fang-edit-link-name").val().trim();
                        const newInfo = html.find("#fang-edit-link-info").val().trim();
                        const newDirectional = html.find("#fang-edit-link-directional").is(":checked");
                        const reverseDirection = html.find("#fang-edit-link-reverse").is(":checked");
                        if (newLabel) link.label = newLabel;
                        link.info = newInfo !== "" ? newInfo : null;
                        link.relationshipType = html.find("#fang-edit-link-type").val() || "";
                        // Only the GM decides what is hidden; a player's save keeps it as it was.
                        if (game.user.isGM) link.gmOnly = html.find("#fang-edit-link-gm-only").is(":checked");
                        link.directional = reverseDirection ? true : newDirectional;
                        if (reverseDirection) {
                            const oldSource = link.source;
                            link.source = link.target;
                            link.target = oldSource;
                        }
                        Hooks.callAll("fang.linkChanged", this, link, "updated");
                        this.initSimulation();
                        this.simulation.alpha(0.05).restart();
                        await this.saveData();
                    }
                },
                cancel: { icon: '<i class="fas fa-times"></i>', label: this._localize("FANG.Dialogs.BtnCancel", "Cancel") }
            },
            default: "save",
            classes: ["dialog", "fang-dialog"], width: 450
        });
    }

    /** Ask, then remove one connection. Resolves true when it was deleted. */
    async _confirmDeleteLink(link) {
        if (!link) return false;
        let geloescht = false;
        await this._openDialog({
            title: this._localize("FANG.Dialogs.DeleteConfirmTitle", "Confirm deletion"),
            content: `<p style="margin-bottom: 15px;">${this._escapeHtml(this._localize("FANG.Dialogs.DeleteLinkContent", "Are you sure you want to delete this connection?"))}</p>`,
            buttons: {
                yes: {
                    icon: '<i class="fas fa-unlink"></i>',
                    label: this._localize("FANG.ContextMenu.DeleteConnection", "Delete connection"),
                    className: "danger-btn",
                    callback: async () => {
                        // By identity, not by a remembered index: the list may have changed
                        // since the menu or the window that offered this was drawn.
                        const index = this.graphData.links.indexOf(link);
                        if (index < 0) return;
                        this.graphData.links.splice(index, 1);
                        geloescht = true;
                        Hooks.callAll("fang.linkChanged", this, link, "deleted");
                        ui.notifications.info(this._localize("FANG.Messages.DeletedLink", "Connection deleted."));
                        this.initSimulation();
                        this.simulation.alpha(0.3).restart();
                        await this.saveData();
                    }
                },
                no: { icon: '<i class="fas fa-times"></i>', label: this._localize("FANG.Dialogs.BtnCancel", "Cancel"), className: "cancel" }
            },
            default: "no",
            classes: ["dialog", "fang-dialog"], width: 400
        });
        return geloescht;
    }

    /**
     * Every connection of one node in a list of its own, reached from the actor editor.
     *
     * Not inside the editor: a character with fifteen connections would push the profile
     * off the screen, and the editor is for the character, not for the people around them.
     * A separate window keeps both readable. Edit and Delete only appear while editing is
     * allowed; the list itself is for anyone who may see the node.
     */
    async _openNodeConnectionsWindow(node) {
        if (!node) return;
        const esc = (v) => this._escapeHtml(v);
        const typen = new Map((this.graphData.relationshipTypes || this._getDefaultRelationshipTypes())
            .map(t => this._normalizeRelationshipType(t)).map(t => [t.id, t]));

        // The window redraws itself after every edit or deletion, so the loop stays until
        // the person closes it rather than after the first action.
        for (;;) {
            const darfBearbeiten = this._canEditGraph(true);
            const eintraege = (this.graphData.links || [])
                .filter(link => {
                    const q = this._getLinkEndpointId(link.source), z = this._getLinkEndpointId(link.target);
                    return (q === node.id || z === node.id) && this._canUserSeeLink(link);
                })
                .map(link => {
                    const q = this._getLinkEndpointId(link.source), z = this._getLinkEndpointId(link.target);
                    const ausgehend = q === node.id;
                    const anderer = this._resolveNodeReference(ausgehend ? z : q);
                    const typ = typen.get(link.relationshipType);
                    return {
                        link,
                        richtung: link.directional ? (ausgehend ? "\u2192" : "\u2190") : "\u2194",
                        andererName: this._getSafeNodeName(anderer),
                        label: link.label || typ?.label || this._localize("FANG.Dropdowns.Links", "Connection"),
                        farbe: typ?.color || "",
                        gmOnly: link.gmOnly === true
                    };
                })
                .sort((a, b) => a.andererName.localeCompare(b.andererName, game.i18n.lang));

            const zeilen = eintraege.map((e, i) => `
                <li class="fang-connection-row" data-index="${i}">
                    <span class="fang-connection-swatch" style="background:${esc(e.farbe || "transparent")}"></span>
                    <span class="fang-connection-text">
                        <span class="fang-connection-label">${esc(e.label)}</span>
                        <span class="fang-connection-dir" aria-hidden="true">${e.richtung}</span>
                        <span class="fang-connection-other">${esc(e.andererName)}</span>
                        ${e.gmOnly ? `<span class="fang-connection-badge">${esc(this._localize("FANG.Dialogs.QuestHiddenFromPlayers", "Hidden from players"))}</span>` : ""}
                    </span>
                    ${darfBearbeiten ? `
                    <span class="fang-connection-actions">
                        <button type="button" class="btn action-btn fang-connection-edit" aria-label="${esc(this._localize("FANG.ContextMenu.EditConnection", "Edit"))}" title="${esc(this._localize("FANG.ContextMenu.EditConnection", "Edit"))}"><i class="fas fa-edit" aria-hidden="true"></i></button>
                        <button type="button" class="btn action-btn danger-btn fang-connection-delete" aria-label="${esc(this._localize("FANG.ContextMenu.DeleteConnection", "Delete connection"))}" title="${esc(this._localize("FANG.ContextMenu.DeleteConnection", "Delete connection"))}"><i class="fas fa-unlink" aria-hidden="true"></i></button>
                    </span>` : ""}
                </li>`).join("");

            const content = `
                <div class="fang-connections">
                    ${eintraege.length
                        ? `<ul class="fang-connection-list">${zeilen}</ul>`
                        : `<p class="fang-hint">${esc(this._localize("FANG.Dialogs.ConnectionsEmpty", "No connections yet."))}</p>`}
                    ${!darfBearbeiten && eintraege.length
                        ? `<p class="fang-hint">${esc(this._localize("FANG.Dialogs.ConnectionsReadOnlyHint", "Editing and deleting need edit mode."))}</p>`
                        : ""}
                </div>`;

            const ergebnis = await this._openPanelEditor({
                title: this._localize("FANG.Dialogs.ConnectionsTitle", "Connections of {name}").replace("{name}", this._getSafeNodeName(node)),
                content,
                buttons: {
                    close: { icon: '<i class="fas fa-times"></i>', label: this._localize("FANG.UI.Close", "Close") }
                },
                default: "close",
                render: (html, dialog) => {
                    html.find(".fang-connection-edit").on("click", (e) => {
                        const i = Number(e.currentTarget.closest(".fang-connection-row")?.dataset.index);
                        dialog.close(`edit:${i}`);
                    });
                    html.find(".fang-connection-delete").on("click", (e) => {
                        const i = Number(e.currentTarget.closest(".fang-connection-row")?.dataset.index);
                        dialog.close(`delete:${i}`);
                    });
                },
                classes: ["dialog", "fang-dialog"], width: 520
            });

            const [aktion, indexText] = String(ergebnis || "").split(":");
            const eintrag = eintraege[Number(indexText)];
            if (aktion === "edit" && eintrag) { await this._openEditLinkDialog(eintrag.link); continue; }
            if (aktion === "delete" && eintrag) { await this._confirmDeleteLink(eintrag.link); continue; }
            return;
        }
    }

    async _onCanvasClick(event) {
        if (this._suppressNextCanvasClick) {
            this._suppressNextCanvasClick = false;
            return;
        }

        // Prevent click logic if we just finished a drag
        if (Date.now() - (this._lastDragTime || 0) < 200) return;

        if (!this.transform) return;

        // Support both mouse and touch events
        const rect = event.target.getBoundingClientRect();
        const mouseX = event.clientX - rect.left;
        const mouseY = event.clientY - rect.top;

        const x = (mouseX - this.transform.x) / this.transform.k;
        const y = (mouseY - this.transform.y) / this.transform.k;

        // If d3.zoom or d3.drag already handled this, we might want to check for it
        // but for now, the 200ms guard handles the collision.

        // 1. Check Nodes (higher priority)
        let clickedNode = null;
        let minNDist = 30; // Radius selection threshold

        for (const node of this._getVisibleNodesForUser()) {
            const dx = x - node.x;
            const dy = y - node.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < minNDist) {
                clickedNode = node;
                minNDist = dist;
            }
        }

        if (clickedNode) {
            if (await this._handleQuickConnectNodeClick(clickedNode)) return;
            if (!game.user.isGM) {
                await this._openLocalNodeInfo(clickedNode);
                return;
            }
            return;
        }

        // 2. Check Links (lower priority)
        let clickedLinkIndex = -1;
        let minLDist = 15 / this.transform.k; // Threshold scaled by zoom

        this.graphData.links.forEach((link, idx) => {
            if (!this._canUserSeeLink(link)) return;
            const s = link.source;
            const t = link.target;
            if (!s || !t || s.x === undefined || t.x === undefined) return;

            let dist;
            const pairInfo = this._linkCounts ? this._linkCounts[link.pairKey] : null;
            const totalParams = pairInfo ? pairInfo.total : 1;

            if (totalParams === 1) {
                // Linear hit detection
                dist = this._pointToSegmentDistance({ x, y }, s, t);
            } else {
                // Curved hit detection (Sampling with segment distance)
                const linkIndex = pairInfo.links.indexOf(idx);
                const offsetMultiplier = (totalParams % 2 === 0)
                    ? (linkIndex % 2 === 0 ? 1 : -1) * (Math.floor(linkIndex / 2) + 0.5)
                    : (linkIndex === 0 ? 0 : (linkIndex % 2 === 0 ? 1 : -1) * Math.floor((linkIndex + 1) / 2));

                const ddx = t.x - s.x;
                const ddy = t.y - s.y;
                const ddist = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
                // Match the rendering spreadDistance formula exactly
                const spreadDistance = 12 + (ddist * 0.05) + (totalParams * 4);
                const finalOffset = offsetMultiplier * spreadDistance;

                // Use canonical direction (A < B) for consistent normal vector
                const isCanonical = this._getLinkEndpointId(link.source) < this._getLinkEndpointId(link.target);
                const cDx = isCanonical ? ddx : -ddx;
                const cDy = isCanonical ? ddy : -ddy;
                const cDist = ddist;
                const nx = -cDy / cDist;
                const ny = cDx / cDist;

                const midX = (s.x + t.x) / 2;
                const midY = (s.y + t.y) / 2;
                const ctrlX = midX + nx * finalOffset * 2;
                const ctrlY = midY + ny * finalOffset * 2;

                // Sample 25 points along the quadratic curve, using segment distance
                const numSamples = 25;
                let minDistToCurve = Infinity;
                let prevPx, prevPy;
                for (let step = 0; step <= numSamples; step++) {
                    const tVal = step / numSamples;
                    const u = 1 - tVal;
                    const px = (u * u) * s.x + 2 * u * tVal * ctrlX + (tVal * tVal) * t.x;
                    const py = (u * u) * s.y + 2 * u * tVal * ctrlY + (tVal * tVal) * t.y;

                    if (step > 0) {
                        // Use point-to-segment distance between consecutive samples
                        const segDist = this._pointToSegmentDistance({ x, y }, { x: prevPx, y: prevPy }, { x: px, y: py });
                        if (segDist < minDistToCurve) minDistToCurve = segDist;
                    }
                    prevPx = px;
                    prevPy = py;
                }
                dist = minDistToCurve;
            }

            if (dist < minLDist) {
                clickedLinkIndex = idx;
                minLDist = dist;
            }
        });

        if (clickedLinkIndex !== -1) {
        } else {
            // Clicked empty space - Reset sidebar selection and hide context menu
            const menu = this.element.querySelector("#fang-context-menu");
            if (menu) menu.classList.add("hidden");
            const edgeMenu = this.element.querySelector("#fang-edge-context-menu");
            if (edgeMenu) edgeMenu.classList.add("hidden");
        }
    }

    _pointToSegmentDistance(p, a, b) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const l2 = dx * dx + dy * dy;
        if (l2 === 0) return Math.sqrt((p.x - a.x) ** 2 + (p.y - a.y) ** 2);
        let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
        t = Math.max(0, Math.min(1, t));
        return Math.sqrt((p.x - (a.x + t * dx)) ** 2 + (p.y - (a.y + t * dy)) ** 2);
    }

    async _onUpdateLink() {
        if (!this._canEditGraph()) return;

        const selectDelete = this.element.querySelector("#deleteSelect");
        const val = selectDelete.value;
        if (!val || !val.startsWith("link|")) return;

        const linkIndex = parseInt(val.split("|")[1]);
        const link = this.graphData.links[linkIndex];
        if (!link) return;

        const newLabel = this.element.querySelector("#editLinkLabel").value.trim();
        const newDirectional = this.element.querySelector("#editLinkDirectional").checked;

        if (!newLabel) {
            ui.notifications.warn(game.i18n.localize("FANG.Messages.WarningNoLabel"));
            return;
        }

        // Apply changes
        link.label = newLabel;
        link.directional = newDirectional;

        // Visual Refresh
        this.initSimulation();
        this.simulation.alpha(0.1).restart();
        this._rebuildSearchMatches(); // Refresh labels in dropdowns

        // Re-select to keep editor open with fresh data
        const newSelect = this.element.querySelector("#deleteSelect");
        if (newSelect) newSelect.value = `link|${linkIndex}`;

        await this.saveData();
        ui.notifications.info(game.i18n.localize("FANG.Messages.SaveSuccess") || "Changes saved.");
    }

    // --- D3 Logic ---

    resizeCanvas() {
        if (!this.canvas) return;

        const newWidth = this.canvas.parentElement.clientWidth;
        const newHeight = this.canvas.parentElement.clientHeight;

        // Prevent layout engines from triggering physics explosion when sized 0x0 temporarily
        if (newWidth === 0 || newHeight === 0) return;

        this.width = newWidth;
        this.height = newHeight;
        this.canvas.width = this.width;
        this.canvas.height = this.height;
        if (this.simulation) {
            // _applyAxisForces rebuilds forceX/forceY against the new width/height, which is
            // all the re-centring a resize needs. (There used to be a forceCenter here too —
            // it hard-shifted the whole graph on every resize; see initSimulation.)
            this._applyAxisForces();
            this.simulation.alpha(0.1).restart(); // Lower alpha bump on resize to prevent wild scattering
        }

        // --- Monitor View Auto-Centering ---
        // If this is the monitor (no sidebar), we want to "pin" the view to the center
        if (game.user.name.toLowerCase().includes("monitor")) {
            if (this._monitorResizeTimeout) clearTimeout(this._monitorResizeTimeout);
            this._monitorResizeTimeout = setTimeout(() => this.zoomToFit(false), 100);
        }
    }

    _initD3() {
        this.canvas = this.element.querySelector("#graphCanvas");
        this.context = this.canvas.getContext("2d");
        if (!this.transform) this.transform = d3.zoomIdentity;
        this.width = this.canvas.parentElement.clientWidth;
        this.height = this.canvas.parentElement.clientHeight;
        this.canvas.width = this.width;
        this.canvas.height = this.height;

        // Initialize simulation
        this.initSimulation();

        // Setup behaviors
        this.zoom = d3.zoom()
            .scaleExtent([0.1, 4])
            .on("zoom", this.zoomed.bind(this));

        d3.select(this.canvas)
            .call(d3.drag()
                .container(this.canvas)
                .subject(this.dragSubject.bind(this))
                .on("start", this.dragstarted.bind(this))
                .on("drag", this.dragged.bind(this))
                .on("end", this.dragended.bind(this)))
            .call(this.zoom)
            // d3.zoom installs its own double-click-to-zoom. We bind dblclick ourselves to
            // open the character sheet, so both fired at once: the sheet opened *and* the
            // canvas zoomed in under it. The sheet is the useful one.
            .on("dblclick.zoom", null);

        this.canvas.addEventListener("mousemove", this._onMouseMove.bind(this));
        this.canvas.addEventListener("mouseleave", this._onMouseLeave.bind(this));

        // Apply initial zoom-to-fit once on window open
        if (!this._initialZoomApplied && this.graphData.nodes.length > 0) {
            this._initialZoomApplied = true;
            // Delay slightly to allow simulation to get initial positions and container to settle
            setTimeout(() => this.zoomToFit(false), 200);
        }
    }

    // While grouping, the cluster target wins over isCenter: a centred character still
    // belongs with their group. Outside the view, isCenter keeps its old meaning.
    _getNodeTargetX(node) {
        const groupedTarget = this._clusterTargets?.get(node?.id);
        if (groupedTarget) return groupedTarget.x;
        return this._getLayoutCenter().x;
    }

    _getNodeTargetY(node) {
        const groupedTarget = this._clusterTargets?.get(node?.id);
        if (groupedTarget) return groupedTarget.y;
        return this._getLayoutCenter().y;
    }

    _getNodeAxisStrength(node) {
        // Grouping needs a firm hand: relationships run across groups and would otherwise
        // drag members out of their cluster far enough to blow up the area drawn around
        // it. Measured on real data — at 0.11 members ended up ~680px off their target.
        // Paired with the weakened link force during grouping (see _applyLinkStrength),
        // 0.9 pins members close enough to their cell that the areas stop overlapping
        // (measured: 57px drift, 0 overlaps, down from 214px / 2 overlaps).
        if (this._groupingMode !== "none" && this._clusterTargets?.has(node?.id)) return 0.9;
        if (node?.isCenter) return 0.4;
        return 0.025;
    }

    /**
     * Set the link force strength for the current mode.
     *
     * Normal view: d3's default, 1/min(degree) — well-connected nodes pull less so the
     * layout does not collapse. Grouping view: almost off. The cluster forces decide the
     * layout there; leaving the links at full strength is what dragged members across cell
     * boundaries and made the group areas overlap. Reducing them is what took the drift
     * from 214px to 57px and the overlaps from 2 to 0.
     */
    _applyLinkStrength() {
        const link = this.simulation?.force("link");
        if (!link) return;
        const endpointId = (v) => (typeof v === "object" ? v?.id : v);
        const degree = new Map();
        for (const l of link.links()) {
            const s = endpointId(l.source), t = endpointId(l.target);
            degree.set(s, (degree.get(s) || 0) + 1);
            degree.set(t, (degree.get(t) || 0) + 1);
        }
        const grouping = this._groupingMode !== "none";
        link.strength((l) => {
            if (grouping) return 0.06;
            const s = endpointId(l.source), t = endpointId(l.target);
            return 1 / Math.max(1, Math.min(degree.get(s) || 1, degree.get(t) || 1));
        });
    }

    /**
     * How far apart the collide force holds any two tokens.
     *
     * Normal view: tokenSize + 120. The big gap is there so the relationship lines
     * between tokens have room to be read.
     *
     * Grouping view: much tighter. There are no relationship lines *inside* a cluster to
     * make room for — members only need to not visually overlap. Keeping the normal 320px
     * here is what stopped three clusters from fitting: the rings could not be packed onto
     * the canvas, so they were scaled down below what collide would allow, and collide then
     * shoved every member back out (measured drift ~250px, all three areas overlapping).
     * A snug radius lets each cluster pack into a tight ring that actually fits.
     *
     * @param {"normal"|"grouping"} [context]  defaults to the current grouping mode
     * @returns {number} collide radius in px
     */
    _getCollideRadius(context = this._groupingMode !== "none" ? "grouping" : "normal") {
        const tokenSize = game.settings.get("fang", "tokenSize");
        // Grouping: the binding constraint is the NAME LABEL, not the token. Labels are
        // drawn centred under the token and run wider than it — the widest in the test
        // graph is 171px. At the old +45 the closest tokens sat 170px apart, so two wide
        // labels touched edge to edge: still unreadable, which is what "immer noch zu eng"
        // was. +70 gives ~206px min separation — the 171px label plus a ~35px gap — while
        // still fitting three across a cell (3 * 206 = 618 < 661px cell width; +80 would be
        // 678 and no longer fit). Safe to widen now only because the areas are clamped to
        // their grid cell, so a wider spread pushes members towards the edge, never into a
        // neighbour.
        return context === "grouping" ? tokenSize + 70 : tokenSize + 120;
    }

    _applyAxisForces() {
        if (!this.simulation) return;
        this.simulation
            .force("x", d3.forceX(node => this._getNodeTargetX(node)).strength(node => this._getNodeAxisStrength(node)))
            .force("y", d3.forceY(node => this._getNodeTargetY(node)).strength(node => this._getNodeAxisStrength(node)));

        // Collide tightens up when grouping turns on and relaxes when it turns off — the
        // clusters need to pack closer than the normal 320px, which is only there to give
        // relationship lines room. Applied here too, not just in initSimulation, because
        // toggling the mode does not rebuild the simulation.
        const collide = this.simulation.force("collide");
        if (collide) collide.radius(this._getCollideRadius());

        // Same for link strength — near-off while grouping, back to normal after.
        this._applyLinkStrength();

        // forceCenter used to be dropped here for grouping, because it fought the cluster
        // targets. It is gone entirely now (see initSimulation) — it fought the user just
        // as hard everywhere else. Nothing left to do.
    }

    _buildFactionClusterTargets() {
        return this._buildClusterTargets("faction");
    }

    /** Cluster nodes by their zone, same layout rules as factions. */
    _buildZoneClusterTargets() {
        return this._buildClusterTargets("zone");
    }

    /**
     * Arrange nodes in orbiting clusters, grouped by faction or by zone.
     *
     * Faction and zone are mutually exclusive on purpose: a character cannot stand with
     * their faction and inside their zone at the same time — two pulls would fight over
     * the same node. See _setGroupingMode.
     *
     * @param {"faction"|"zone"} mode
     * @returns {Map<string,{x:number,y:number}>|null} null when there is nothing to group
     */
    _buildClusterTargets(mode) {
        const groupKey = mode === "zone" ? "zoneId" : "factionId";
        const known = mode === "zone"
            ? new Set((this.graphData.zones || []).map(z => z.id))
            : new Set((this.graphData.factions || []).map(f => f.id));

        const buckets = new Map();
        const allNodes = Array.isArray(this.graphData.nodes) ? this.graphData.nodes : [];

        for (const node of allNodes) {
            if (!node) continue;
            // isCenter pins a node to the middle of the canvas — meaningful in the normal
            // view (the boss sits centre stage), wrong here: while grouping, everyone
            // belongs with their group. Leaving them behind stretched their group's area
            // from the cluster all the way to the canvas centre, which is what made
            // areas overlap even when the groups themselves were cleanly separated.
            const group = node[groupKey];
            if (!group || !known.has(group)) continue;
            if (!buckets.has(group)) buckets.set(group, []);
            buckets.get(group).push(node);
        }

        const groupedEntries = Array.from(buckets.entries()).filter(([, nodes]) => nodes.length > 0);
        if (groupedEntries.length < 2) return null;

        const targets = new Map();

        // Lay the clusters out on a GRID, not a ring around the centre.
        //
        // The old orbit layout put cluster centres on a circle, which wastes the corners of
        // a rectangular canvas and, worse, packed the centres closer than the drawn areas
        // need: the spacing formula only counted the rings, never the padding the box adds
        // around them, so three areas overlapped no matter how the physics settled. Twice
        // reported as "die Kästen überlagern sich".
        //
        // A grid tiles the canvas into one cell per group. Cells cannot overlap by
        // construction, and the drawn area is clamped to its cell (see the draw code), so
        // the areas cannot overlap either — regardless of how far members drift. Members
        // are then laid out on a sub-grid *within* the cell, not a ring, so their labels
        // have room.
        const clusterCount = groupedEntries.length;
        const pad = Math.max(70, (game.settings.get("fang", "tokenSize") || 33) * 2.4);
        const gap = 24; // breathing room between neighbouring cells

        // Columns/rows chosen to match the canvas shape, so cells stay as square as the
        // aspect ratio allows (a wide canvas gets more columns).
        const cols = Math.max(1, Math.min(clusterCount,
            Math.round(Math.sqrt(clusterCount * (this.width / this.height)))));
        const rows = Math.ceil(clusterCount / cols);
        const cellW = this.width / cols;
        const cellH = this.height / rows;

        // Each group's cell, so the drawing can clamp its area to it. Even if a member
        // drifts to the cell edge, the drawn box stops at the boundary and the areas can
        // never overlap.
        this._groupingCells = new Map();

        groupedEntries.forEach(([groupId, members], clusterIndex) => {
            const col = clusterIndex % cols;
            const row = Math.floor(clusterIndex / cols);
            // Last row may be short; centre its cells across the width.
            const itemsInRow = Math.min(cols, clusterCount - row * cols);
            const rowOffset = (cols - itemsInRow) * cellW / 2;
            const clusterX = rowOffset + (col + 0.5) * cellW;
            const clusterY = (row + 0.5) * cellH;

            this._groupingCells.set(groupId, {
                x0: clusterX - cellW / 2 + gap / 2,
                x1: clusterX + cellW / 2 - gap / 2,
                y0: clusterY - cellH / 2 + gap / 2,
                y1: clusterY + cellH / 2 - gap / 2
            });

            if (members.length === 1) {
                targets.set(members[0].id, { x: clusterX, y: clusterY });
                return;
            }

            // Arrange members on a GRID that fills the cell, not a ring at its centre.
            // A ring puts everyone on one small circle — fine for two or three, but five
            // crammed onto it and, worse, their name labels (wider than the tokens) piled
            // on top of each other: "man kann kaum was lesen". A grid spreads members
            // across the whole rectangular cell, so each token *and its label* gets its own
            // patch of space.
            //
            // Placement uses nearly the whole cell (only a small edge margin), not the
            // padded box: the point is to push members apart for their labels, and the
            // drawn area is clamped to the cell anyway, so a member near the edge cannot
            // make the box bleed into a neighbour.
            // Small margin so the grid uses almost the full cell width — the grid step then
            // matches the collide separation (~206px), instead of the two fighting: a
            // narrower grid would place members closer than collide wants, and collide would
            // shove them apart into a messier layout.
            const placeMargin = 20;
            const usableW = Math.max(1, cellW - placeMargin * 2);
            const usableH = Math.max(1, cellH - placeMargin * 2);
            const n = members.length;
            // Columns matched to the cell's shape, so the grid stays roughly square.
            const gCols = Math.max(1, Math.min(n, Math.round(Math.sqrt(n * (usableW / usableH)))));
            const gRows = Math.ceil(n / gCols);
            const stepX = usableW / gCols;
            const stepY = usableH / gRows;

            members.forEach((member, i) => {
                const gc = i % gCols;
                const gr = Math.floor(i / gCols);
                // Last grid row may be short; centre it.
                const inThisRow = Math.min(gCols, n - gr * gCols);
                const rowInset = (gCols - inThisRow) * stepX / 2;
                targets.set(member.id, {
                    x: clusterX - usableW / 2 + rowInset + (gc + 0.5) * stepX,
                    y: clusterY - usableH / 2 + (gr + 0.5) * stepY
                });
            });
        });

        return targets;
    }

    /**
     * Reflect the current grouping mode in the segmented control.
     *
     * The label no longer flips to "Reset grouping" when a mode is active — that trick
     * existed because two buttons had to double as their own off-switch. The control now
     * has a "none" segment, so each segment can just say what it is and show whether it
     * is the selected one.
     */
    _updateGroupingButtonStates() {
        const segments = this.element?.querySelectorAll?.(".fang-segment[data-grouping]") ?? [];
        for (const segment of segments) {
            const active = segment.dataset.grouping === this._groupingMode;
            segment.classList.toggle("active", active);
            segment.setAttribute("aria-checked", active ? "true" : "false");
            segment.disabled = !game.user.isGM;
        }

        // While a grouping view is on, positions are read-only. Say so where it is
        // decided, instead of only warning after someone tries to drag a token.
        const lockedHint = this.element?.querySelector?.("#groupingLockedHint");
        if (lockedHint) lockedHint.hidden = this._groupingMode === "none";
    }

    /** @deprecated kept so older call sites keep working — use _updateGroupingButtonStates */
    _updateGroupByFactionButtonState() {
        this._updateGroupingButtonStates();
    }

    /**
     * Remember where every node sits before we start pushing them around, so switching
     * grouping off can put the layout back the way the user arranged it.
     * Only taken on the first activation — switching faction <-> zone must keep the
     * original arrangement as the thing we return to.
     */
    _captureLayoutSnapshot() {
        if (this._layoutSnapshot) return;
        this._layoutSnapshot = new Map();
        for (const node of this.graphData.nodes ?? []) {
            if (node?.id) this._layoutSnapshot.set(node.id, { x: node.x, y: node.y });
        }
    }

    /**
     * A node created while the grouping view is on has no entry in the snapshot, so a
     * reset would leave it wherever the clustering forces parked it. Record the spot it
     * was actually dropped at, so reset puts it there.
     * No-op when grouping is off — then the drop position is simply the live position.
     */
    _rememberDropPosition(node) {
        if (!this._layoutSnapshot || !node?.id) return;
        if (this._layoutSnapshot.has(node.id)) return;
        this._layoutSnapshot.set(node.id, { x: node.x, y: node.y });
    }

    /** Put the nodes back where they were before grouping started. */
    _restoreLayoutSnapshot() {
        if (!this._layoutSnapshot) return;
        for (const node of this.graphData.nodes ?? []) {
            const pos = this._layoutSnapshot.get(node.id);
            if (!pos) continue;                 // added while grouping was on — leave it
            node.x = pos.x;
            node.y = pos.y;
            node.vx = 0;                        // no leftover momentum
            node.vy = 0;
            // Pins were released to let the clustering move everyone; put them back on the
            // restored position, not on wherever the pin used to point.
            if (node.pinned) {
                node.fx = pos.x;
                node.fy = pos.y;
            }
        }
        // The simulation holds different node objects than graphData after a rebuild.
        const live = this.simulation?.nodes() ?? [];
        for (const node of live) {
            const pos = this._layoutSnapshot.get(node.id);
            if (!pos) continue;
            node.x = pos.x; node.y = pos.y; node.vx = 0; node.vy = 0;
            if (node.pinned) { node.fx = pos.x; node.fy = pos.y; }
        }
        this._layoutSnapshot = null;
    }

    /**
     * Switch grouping between off, by faction and by zone.
     *
     * Exactly one at a time: a character belongs to a faction *and* sits in a zone, so
     * two clustering forces would pull the same node in different directions. Picking
     * one replaces the other.
     *
     * @param {"none"|"faction"|"zone"} mode
     */
    _setGroupingMode(mode) {
        if (!this.simulation) return;
        // Picking the mode that is already on is a no-op. It used to toggle back to "none",
        // which made sense when two buttons were the only way to switch grouping off —
        // now the segmented control has an explicit "none", and a radio group that
        // unselects itself when you press the selected option would just be confusing.
        if (mode === this._groupingMode) return;

        if (mode === "none") {
            this._restoreLayoutSnapshot();
            this._clusterTargets = null;
            this._groupingMode = "none";
            if (!this._isLayoutAuthority()) this._applyFollowerHold();
            this._applyAxisForces();
            this.simulation.alpha(0.35).restart();           // settle gently, don't fling
            this._updateGroupingButtonStates();
            ui.notifications.info(this._localize("FANG.Messages.GroupingReset", "Grouping reset — previous layout restored."));
            return;
        }

        const targets = mode === "zone" ? this._buildZoneClusterTargets() : this._buildFactionClusterTargets();
        if (!targets) {
            ui.notifications.warn(mode === "zone"
                ? this._localize("FANG.Messages.ZoneGroupingInsufficient", "Assign characters to at least two zones first.")
                : game.i18n.localize("FANG.Messages.FactionGroupingInsufficient"));
            return;
        }

        this._captureLayoutSnapshot();                        // before the first push only
        // Release pins for the duration of the view: a pinned node ignores the cluster
        // forces entirely and would just sit there while its group forms elsewhere.
        // _restoreLayoutSnapshot puts both the position and the pin back.
        for (const node of this.simulation.nodes()) {
            if (node.pinned || !this._wasLayoutAuthority) { node.fx = null; node.fy = null; }
        }
        this._glideTargets = null;
        this._clusterTargets = targets;
        this._groupingMode = mode;
        this._applyAxisForces();
        this.simulation.alpha(0.9).restart();
        this._updateGroupingButtonStates();
        const applied = mode === "zone"
            ? this._localize("FANG.Messages.ZoneGroupingApplied", "Grouped by zone.")
            : game.i18n.localize("FANG.Messages.FactionGroupingApplied");
        // Say up front that this is a view, so the locked positions are expected
        // behaviour rather than a surprise. Where the view is shared with players (an
        // add-on streams the layout), say too when it is kept from them.
        const private_ = typeof this._streamLayout === "function" && !this._groupingShownToPlayers(mode)
            ? ` ${this._localize("FANG.Messages.GroupingNotForPlayers", "Players keep their usual view, because this grouping would reveal factions or places they do not know yet.")}`
            : "";
        ui.notifications.info(`${applied} ${this._localize("FANG.Messages.GroupingIsAView", "This is a view — positions stay locked until you reset it.")}${private_}`);
    }

    /**
     * Whether every player may see the grouping as it stands: no group in it is a faction
     * hidden from players or a place one of them does not know. Only groups that a
     * character visible to some player belongs to count; the rest never shows.
     *
     * The boxes are drawn per viewer anyway, but the arrangement is shared: characters
     * pulled together by a hidden faction still stand together, box or not, and that says
     * as much as the box would.
     *
     * @param {"none"|"faction"|"zone"} [mode]
     * @returns {boolean}
     */
    _groupingShownToPlayers(mode = this._groupingMode) {
        if (mode !== "faction" && mode !== "zone") return true;
        const players = game.users?.filter(u => !u.isGM) ?? [];
        if (!players.length) return true;
        const key = mode === "zone" ? "zoneId" : "factionId";
        const used = new Set((this.graphData?.nodes ?? [])
            .filter(n => n?.[key] && players.some(u => this._canUserSeeNode?.(n, u) !== false))
            .map(n => n[key]));
        for (const id of used) {
            if (mode === "zone") {
                const zone = this._zoneById(id);
                if (zone && players.some(u => !this._canUserSeeZone(zone, u))) return false;
            } else {
                const faction = (this.graphData?.factions ?? []).find(f => f.id === id);
                if (faction && faction.playerVisible === false) return false;
            }
        }
        return true;
    }

    _onToggleGroupByFaction() {
        this._setGroupingMode("faction");
    }

    _onToggleGroupByZone() {
        this._setGroupingMode("zone");
    }

    /**
     * One layout for everyone. Only one client runs the physics, the active GM; when its
     * simulation comes to rest it stores every position, and every other client shows
     * exactly those. Before this each client settled its own layout around the centre of
     * its own window, so two people looking at the same graph saw two arrangements.
     */
    /** Tells two windows of the same user apart. */
    _getSessionId() {
        return this._sessionId ??= foundry.utils.randomID();
    }

    _isLayoutAuthority() {
        if (!game.user) return false;
        if (this._groupingMode !== "none") return true;          // a view of your own
        return this._isTrueAuthority();
    }

    /** The one whose simulation everyone follows, grouping view or not. */
    _isTrueAuthority() {
        if (!game.user) return false;
        // The same user with the graph open twice (a second tab, a tablet) would be two
        // simulations. An add-on that can see the other window sets this; that window yields.
        if (this._authorityYield) return false;
        const activeGM = !!game.user.isGM && game.users?.activeGM?.id === game.user.id;
        if (this._isCollaborativeMode()) return activeGM;
        // Classic mode: the editor's simulation counts while someone holds the lock. The
        // lock governs editing, not the layout, so without one the active GM lays out, as
        // it always did; a fresh world would otherwise sit in a random pile.
        const lock = game.journal?.getName("FANG Graph")?.getFlag("fang", "editLock");
        return lock ? lock.userId === game.user.id : activeGM;
    }

    /**
     * A follower runs no physics: every node is held where the store, or the authority's
     * stream, put it. Positions arrive through applyLayoutPositions and glide into place.
     */
    _applyFollowerHold() {
        for (const node of this.simulation?.nodes() ?? []) {
            if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
            node.fx = node.x;
            node.fy = node.y;
            node.vx = 0;
            node.vy = 0;
        }
    }

    /** The role can change with the lock, the mode or a GM leaving. */
    _syncLayoutRole() {
        if (!this.simulation) return;
        const authority = this._isLayoutAuthority();
        if (authority === this._wasLayoutAuthority) return;
        this._wasLayoutAuthority = authority;
        if (authority) {
            this._glideTargets = null;
            this._remoteGroupingMode = "none";
            for (const node of this.simulation.nodes()) {
                if (!node.pinned) { node.fx = null; node.fy = null; }
            }
            this.simulation.alpha(0.1).restart();
        } else {
            this._applyFollowerHold();
        }
    }

    /**
     * New positions for a follower, from a save or from an add-on's stream. Nodes glide
     * there over a few frames instead of jumping. The node on the pointer is left alone.
     */
    applyLayoutPositions(positions, { glide = true, source = "store", grouping = null } = {}) {
        if (!this.simulation || this._isLayoutAuthority() || this._groupingMode !== "none") return;
        if (source === "stream") {
            this._streamSeenAt = Date.now();
            // The authority's grouping view travels with its positions: the boxes are drawn
            // here too, and nothing can be dragged while the picture is a view.
            const remote = grouping === "faction" || grouping === "zone" ? grouping : "none";
            if (remote !== (this._remoteGroupingMode ?? "none")) { this._remoteGroupingMode = remote; this.ticked(); }
        }
        const targets = this._glideTargets ??= new Map();
        for (const p of positions ?? []) {
            if (!p?.id || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
            targets.set(p.id, { x: p.x, y: p.y });
        }
        if (!glide) { this._glideStep(1); return; }
        if (this._glideFrame) return;
        const step = () => {
            this._glideFrame = null;
            if (!this._glideTargets?.size || !this.rendered) return;
            this._glideStep(0.35);
            if (this._glideTargets.size) this._glideFrame = requestAnimationFrame(step);
        };
        this._glideFrame = requestAnimationFrame(step);
    }

    _glideStep(factor) {
        const targets = this._glideTargets;
        if (!targets?.size) return;
        const stored = new Map((this.graphData?.nodes ?? []).map(n => [n.id, n]));
        for (const node of this.simulation?.nodes() ?? []) {
            const t = targets.get(node.id);
            if (!t) continue;
            if (this._isDragging && node.id === this._dragNodeId) { targets.delete(node.id); continue; }
            const dx = t.x - node.x, dy = t.y - node.y;
            const done = factor >= 1 || Math.hypot(dx, dy) < 0.5;
            node.x = done ? t.x : node.x + dx * factor;
            node.y = done ? t.y : node.y + dy * factor;
            node.fx = node.x; node.fy = node.y; node.vx = 0; node.vy = 0;
            const s = stored.get(node.id);
            if (s && s !== node) { s.x = node.x; s.y = node.y; }
            if (done) targets.delete(node.id);
        }
        const known = new Set((this.simulation?.nodes() ?? []).map(n => n.id));
        for (const id of [...targets.keys()]) if (!known.has(id)) targets.delete(id);
        this.ticked();
    }

    /**
     * A refresh from the store. A follower keeps its picture and glides to the stored
     * positions. The authority keeps its positions outright: its simulation is the truth,
     * and reloading the stored ones would throw it back to the state before the last
     * movement and make it settle all over again, for everyone to see.
     */
    async refreshAndGlide() {
        const before = new Map((this.simulation?.nodes() ?? []).map(n => [n.id, { x: n.x, y: n.y, vx: n.vx, vy: n.vy }]));
        await this.refreshFromServer();
        const targets = this.graphData.nodes.map(n => ({ id: n.id, x: n.x, y: n.y }));
        for (const node of this.graphData.nodes) {
            const b = before.get(node.id);
            if (b) { node.x = b.x; node.y = b.y; }
        }
        this.initSimulation();
        if (this._isLayoutAuthority()) {
            for (const node of this.simulation?.nodes() ?? []) {
                const b = before.get(node.id);
                if (b) { node.vx = b.vx ?? 0; node.vy = b.vy ?? 0; }
            }
            return;
        }
        // A live stream from the authority is fresher than the store; the store lags
        // behind it until the next save and would pull the picture back in between.
        if (Date.now() - (this._streamSeenAt ?? 0) < 3000) return;
        this.applyLayoutPositions(targets);
    }

    /**
     * Every client runs the same physics from the same stored positions, so all of them
     * compute the same layout; the authority merely stores what everyone already sees.
     * The one input that used to differ was the centre the graph is pulled towards: it
     * was the middle of each client's own window. It is now a point in graph space, the
     * centre of the stored layout, the same on every client.
     */
    _getLayoutCenter() {
        if (!this._layoutCenter) {
            const placed = (this.graphData?.nodes ?? []).filter(n => Number.isFinite(n.x) && Number.isFinite(n.y));
            this._layoutCenter = placed.length
                ? { x: placed.reduce((s, n) => s + n.x, 0) / placed.length, y: placed.reduce((s, n) => s + n.y, 0) / placed.length }
                : { x: this.width / 2, y: this.height / 2 };
        }
        return this._layoutCenter;
    }

    /** The authority's simulation came to rest: store the layout if it moved. */
    _onSimulationSettled() {
        if (!this._isLayoutAuthority() || !this.rendered || this._groupingMode !== "none") return;
        if (this._isDragging || this._settleSaveInFlight || this._baseline === undefined) return;
        const stored = new Map((this._baseline?.nodes ?? []).map(n => [n.id, n]));
        const live = this.simulation?.nodes() ?? [];
        const moved = live.some(n => {
            const s = stored.get(n.id);
            return !s || Math.abs((s.x ?? 0) - n.x) > 1 || Math.abs((s.y ?? 0) - n.y) > 1;
        });
        if (!moved) return;
        for (const n of live) (this._draggedNodeIds ??= new Set()).add(n.id);
        this._settleSaveInFlight = true;
        this.saveData().finally(() => { this._settleSaveInFlight = false; });
    }

    initSimulation() {
        this._updateEmptyHint();
        const hadSimulation = !!this.simulation;
        // Portraits already loaded by the previous build. A rebuild after a refresh gets
        // fresh node objects; loading every portrait again painted a red disc under each
        // token for a frame, visible through transparent portraits.
        const previousImages = new Map((this.simulation?.nodes() ?? []).filter(n => n.imgElement).map(n => [n.id, n.imgElement]));
        const previousAlpha = this.simulation?.alpha() ?? 1;
        if (this.simulation) this.simulation.stop();

        const nodeIds = new Set(this.graphData.nodes.map(n => n.id));
        const links = this.graphData.links
            .map(d => ({
                ...d,
                source: typeof d.source === "object" ? d.source?.id : d.source,
                target: typeof d.target === "object" ? d.target?.id : d.target,
                directional: !!d.directional
            }))
            .filter(d => d.source && d.target && nodeIds.has(d.source) && nodeIds.has(d.target));
        const nodes = this.graphData.nodes.map(d => {
            const oldNode = this.graphData.nodes.find(n => n.id === d.id);
            let nInfo = d;
            if (oldNode && oldNode.x !== undefined) {
                nInfo = {
                    ...d,
                    x: oldNode.x,
                    y: oldNode.y,
                    vx: 0, // Reset velocity on load to prevent residual explosion
                    vy: 0, // Reset velocity on load to prevent residual explosion
                    isCenter: oldNode.isCenter || false
                };
            } else {
                nInfo = {
                    ...d,
                    x: this.width / 2 + (Math.random() - 0.5) * 50,
                    y: this.height / 2 + (Math.random() - 0.5) * 50,
                    isCenter: d.isCenter || false
                };
            }

            // A hold from a previous build (follower, drop) must not survive the rebuild:
            // the role may have changed. Followers are held again below.
            nInfo.fx = null;
            nInfo.fy = null;
            // A pinned node was placed by hand. fx/fy are runtime-only (never stored), so
            // they have to be restored from the stored `pinned` flag on every rebuild —
            // otherwise the physics reclaims the node the next time the window opens.
            if (nInfo.pinned) {
                nInfo.fx = nInfo.x;
                nInfo.fy = nInfo.y;
            }

            // Cache token image
            const kept = nInfo.imgElement ? null : previousImages.get(d.id);
            if (kept && kept._fangSrc === this._getNodeImageSource(nInfo)) {
                nInfo.imgElement = kept;
            } else if (!nInfo.imgElement) {
                const imgSrc = this._getNodeImageSource(nInfo);
                const img = new Image();
                img._fangSrc = imgSrc;
                img.onerror = () => {
                    // Placeholder default image may not exist yet; keep a hard fallback.
                    if (nInfo?.isPlaceholder && img.src !== FANG_FALLBACK_PLACEHOLDER_IMG) {
                        img.src = FANG_FALLBACK_PLACEHOLDER_IMG;
                        return;
                    }
                    img.src = "icons/svg/mystery-man.svg";
                };
                img.src = imgSrc;
                img.onload = () => {
                    this._analyzeImage(imgSrc, img);
                    if (this.simulation) this.simulation.alpha(0.05).restart();
                };
                nInfo.imgElement = img;
            } else if (oldNode && oldNode.imgElement) {
                nInfo.imgElement = oldNode.imgElement;
            }
            return nInfo;
        });

        // Graph data changed while grouping is on — recompute the cluster targets.
        // If there is nothing left to group by, fall back to the ungrouped layout.
        if (this._groupingMode !== "none") {
            const refreshedTargets = this._groupingMode === "zone"
                ? this._buildZoneClusterTargets()
                : this._buildFactionClusterTargets();
            if (refreshedTargets) {
                this._clusterTargets = refreshedTargets;
            } else {
                this._restoreLayoutSnapshot();
                this._groupingMode = "none";
                this._clusterTargets = null;
                this._updateGroupingButtonStates();
            }
        }

        const cosmicWindEnabled = game.settings.get("fang", "enableCosmicWind");

        // Link distance and collision radius have to agree, or connected nodes sit in a
        // tug-of-war forever: the link pulls them to its distance, collision shoves them
        // back out to twice its radius, neither ever wins. Measured before this: the link
        // wanted 300px while collision demanded 320px, and 7 of 17 connected pairs sat in
        // that contradiction permanently. That is why the graph never actually settled —
        // alpha reaching its floor only means frozen, the tension is still there, so
        // anything that woke the simulation made the whole layout lurch.
        // Deriving one from the other keeps them consistent at any token size.
        const tokenSize = game.settings.get("fang", "tokenSize");
        const collideRadius = this._getCollideRadius();
        // Link distance follows the *normal* collide radius, not the current one — links
        // only exist in the normal view, and this keeps the two consistent there.
        const linkDistance = Math.max(tokenSize * 4 + 140, (tokenSize + 120) * 2 + 20);

        if (this.simulation) this.simulation.stop();
        // No forceCenter on purpose. It is not a force in the usual sense: it hard-shifts
        // every node each tick so their centre of mass sits dead centre, ignoring alpha
        // entirely. The graph therefore snapped back the instant anything woke the
        // simulation — measured on real data: 606px on a plain alpha(0.05) wake-up vs
        // 186px without it, and 146px just from opening the edit lock. Worse, dragging one
        // node moved the centre of mass, so every *other* node got shoved the opposite way
        // (414px vs 194px). forceX/forceY below already pull towards the middle, softly and
        // scaled by alpha, which is the behaviour we actually want.
        this.simulation = d3.forceSimulation(nodes)
            .force("charge", d3.forceManyBody().strength(-1000))
            .force("link", d3.forceLink(links).id(d => d.id).distance(linkDistance))
            .force("x", d3.forceX(node => this._getNodeTargetX(node)).strength(node => this._getNodeAxisStrength(node)))
            .force("y", d3.forceY(node => this._getNodeTargetY(node)).strength(node => this._getNodeAxisStrength(node)))
            .force("collide", d3.forceCollide().radius(collideRadius))
            .force("link-avoidance", this._createLinkRepulsionForce())
            .on("tick", this.ticked.bind(this))
            .on("end", () => this._onSimulationSettled());
        this._wasLayoutAuthority = this._isLayoutAuthority();
        if (!this._wasLayoutAuthority) this._applyFollowerHold();

        // Link strength depends on the mode — full when showing relationships, almost off
        // while grouping so the cluster forces can win.
        this._applyLinkStrength();

        // A fresh forceSimulation starts at full heat (alpha 1) and spends ~300 ticks
        // rearranging everything. That is right the first time, but this method also runs
        // on every render() — opening the edit lock re-renders, and the graph would fly
        // apart for no reason.
        // Carrying the previous alpha over is the point: a settled graph (alpha at the
        // 0.001 floor) is not *balanced*, it is merely frozen — the forces are still under
        // tension. Waking it with any fixed alpha lets it resume rearranging, which is why
        // opening the edit lock shoved every token by 146px. Rebuilding must preserve the
        // motion state, not invent one. Callers that *want* heat set their own alpha after.
        if (hadSimulation) this.simulation.alpha(previousAlpha);

        // Start a pure visual render loop that triggers ticked() 60fps unconditionally
        if (this._animationFrameId) cancelAnimationFrame(this._animationFrameId);
        const renderLoop = () => {
            // Solange in einem Editor geschrieben wird (Notiz, Chronik, Beschreibung), steht
            // der Wind still. Sonst zeichnet FANG unter dem Dialog jedes Bild den ganzen
            // Graphen neu, und auf einem schwächeren Gerät ruckelt dadurch jeder Tastendruck
            // (Albrion, 12.12.2026). Das Suchfeld ist kein contenteditable und bleibt unberührt.
            const typing = document.activeElement?.isContentEditable === true;
            if (this.context && cosmicWindEnabled && !typing) {
                // Force an update when D3 is asleep (alpha below threshold)
                if (this.simulation && this.simulation.alpha() < 0.05) {
                    this.ticked();
                }
            }
            this._animationFrameId = requestAnimationFrame(renderLoop);
        };
        renderLoop();

        this.graphData.nodes = nodes;
        this._updateGroupByFactionButtonState();

        // --- Monitor View Auto-Centering (on Sync) ---
        if (game.user.name.toLowerCase().includes("monitor")) {
            setTimeout(() => this.zoomToFit(false), 300);
        }
        this.graphData.links = links;
    }

    _createLinkRepulsionForce() {
        let nodes;
        const force = (alpha) => {
            const links = this.graphData.links;
            const repulsionRadius = 80; // Increased: The-distance nodes must keep from lines
            const strength = 1.2 * alpha; // Slightly stronger push

            for (let i = 0; i < nodes.length; i++) {
                const node = nodes[i];
                for (let j = 0; j < links.length; j++) {
                    const link = links[j];
                    if (!link.source || !link.target) continue;
                    // Don't repel from lines the node is directly attached to
                    if (this._getLinkEndpointId(link.source) === node.id || this._getLinkEndpointId(link.target) === node.id) continue;

                    const x1 = link.source.x, y1 = link.source.y;
                    const x2 = link.target.x, y2 = link.target.y;
                    const x0 = node.x, y0 = node.y;

                    let projX, projY;
                    const pairInfo = this._linkCounts ? this._linkCounts[link.pairKey] : null;
                    const totalParams = pairInfo ? pairInfo.total : 1;

                    if (totalParams === 1) {
                        // Mathematics for point-to-line-segment distance
                        const l2 = (x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1);
                        if (l2 === 0) continue;
                        let t = ((x0 - x1) * (x2 - x1) + (y0 - y1) * (y2 - y1)) / l2;
                        t = Math.max(0, Math.min(1, t)); // Constrain to segment
                        projX = x1 + t * (x2 - x1);
                        projY = y1 + t * (y2 - y1);
                    } else {
                        // For curved links, repel from the mid-point of the curve (simplified)
                        const linkIndex = pairInfo.links.indexOf(j);
                        const offsetMultiplier = (totalParams % 2 === 0) ? (linkIndex % 2 === 0 ? 1 : -1) * (Math.floor(linkIndex / 2) + 0.5) : (linkIndex === 0 ? 0 : (linkIndex % 2 === 0 ? 1 : -1) * Math.floor((linkIndex + 1) / 2));

                        // Use canonical direction (A < B) for consistent normal vector
                        const isCanonical = this._getLinkEndpointId(link.source) < this._getLinkEndpointId(link.target);
                        const cX1 = isCanonical ? x1 : x2;
                        const cY1 = isCanonical ? y1 : y2;
                        const cX2 = isCanonical ? x2 : x1;
                        const cY2 = isCanonical ? y2 : y1;

                        const ddx = cX2 - cX1;
                        const ddy = cY2 - cY1;
                        const ddist = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
                        const spreadDistance = 12 + (ddist * 0.05) + (totalParams * 4);
                        const finalOffset = offsetMultiplier * spreadDistance;
                        const nx = -ddy / ddist;
                        const ny = ddx / ddist;
                        const midX = (x1 + x2) / 2;
                        const midY = (y1 + y2) / 2;
                        projX = midX + nx * finalOffset * 2;
                        projY = midY + ny * finalOffset * 2;
                    }

                    const dx = x0 - projX;
                    const dy = y0 - projY;
                    let dist = Math.sqrt(dx * dx + dy * dy);

                    if (dist < repulsionRadius) {
                        // Node is too close to line/curve center, repel perpendicularly
                        if (dist === 0) {
                            dist = 1;
                            node.vx += (Math.random() - 0.5) * strength * 10;
                            node.vy += (Math.random() - 0.5) * strength * 10;
                        } else {
                            const pushFactor = ((repulsionRadius - dist) / dist) * strength;
                            node.vx += dx * pushFactor;
                            node.vy += dy * pushFactor;
                        }
                    }
                }
            }
        };

        force.initialize = (_) => { nodes = _; };
        return force;
    }





    ticked() {
        if (!this.context) return;
        const transform = this.transform || globalThis.d3?.zoomIdentity || { x: 0, y: 0, k: 1 };
        if (!this.transform) this.transform = transform;

        // Visual Cosmic Wind Calculation (Does NOT affect D3 math)
        const cosmicWindEnabled = game.settings.get("fang", "enableCosmicWind");
        const amplitude = game.settings.get("fang", "cosmicWindStrength") || 4.0;
        const time = Date.now() * 0.003;
        const speed = 1.0;

        // Fetch Boss Aura Color safely (V13 ColorField returns a Color instance/Number, not a string)
        let centerColorRaw = game.settings.get("fang", "centerNodeColor");
        let centerColorHex = "#d4af37";
        if (centerColorRaw) {
            if (typeof centerColorRaw === "string") {
                centerColorHex = centerColorRaw;
            } else if (centerColorRaw.css) {
                centerColorHex = centerColorRaw.css;
            } else if (typeof centerColorRaw === "number") {
                centerColorHex = "#" + centerColorRaw.toString(16).padStart(6, '0');
            }
        }

        let auraR = 212, auraG = 175, auraB = 55; // Default Gold RGB
        if (/^#([A-Fa-f0-9]{3}){1,2}$/.test(centerColorHex)) {
            let c = centerColorHex.substring(1).split('');
            if (c.length === 3) {
                c = [c[0], c[0], c[1], c[1], c[2], c[2]];
            }
            c = '0x' + c.join('');
            auraR = (c >> 16) & 255;
            auraG = (c >> 8) & 255;
            auraB = c & 255;
        }

        // Create a lookup for rendered positions
        const renderPos = {};
        const visibleNodes = this._getVisibleNodesForUser();
        const visibleLinks = (this.graphData.links || [])
            .map((link, index) => ({ link, index }))
            .filter(entry => this._canUserSeeLink(entry.link));

        visibleNodes.forEach(node => {
            let rx = node.x;
            let ry = node.y;

            const windFree = !node.pinned && node.id !== this._dragNodeId
                && (!this._isLayoutAuthority() || node.fx === undefined || node.fx === null);
            if (cosmicWindEnabled && windFree) {
                let hash = 0;
                for (let i = 0; i < node.id.length; i++) {
                    hash = node.id.charCodeAt(i) + ((hash << 5) - hash);
                }
                const phaseX = (hash % 100) / 100.0 * Math.PI * 2;
                const phaseY = ((hash >> 2) % 100) / 100.0 * Math.PI * 2;

                // Set X/Y drifting effect
                rx += Math.sin(time * speed + phaseX) * amplitude;
                ry += Math.cos(time * speed * 0.8 + phaseY) * amplitude;
            }
            renderPos[node.id] = { x: rx, y: ry };
        });

        // --- Hover focus logic ---
        const hoveredNodeId = this._hoveredNodeId;
        const connectedNodeIds = new Set();
        if (hoveredNodeId) {
            connectedNodeIds.add(hoveredNodeId);
            visibleLinks.forEach(({ link }) => {
                const sId = this._getLinkEndpointId(link.source);
                const tId = this._getLinkEndpointId(link.target);
                if (sId === hoveredNodeId) connectedNodeIds.add(tId);
                if (tId === hoveredNodeId) connectedNodeIds.add(sId);
            });
        }

        const searchActive = !!this._normalizeSearchText(this._searchQuery).trim();
        const isolateSearch = searchActive && !!this._searchIsolate;
        const exactNodeMatches = this._searchMatchedNodeIds;
        const exactLinkMatches = this._searchMatchedLinkIndices;
        const visibleNodeIds = new Set();
        const getId = (ref) => (typeof ref === "object" ? ref?.id : ref);
        const factionsById = new Map((this.graphData.factions || []).map(f => [f.id, this._normalizeFaction(f)]));
        const visibleLegendFactions = Array.from(factionsById.values()).filter(f => this._shouldShowFactionInLegendToCurrentUser(f));

        if (isolateSearch) {
            exactNodeMatches.forEach(id => visibleNodeIds.add(id));
            visibleLinks.forEach(({ link, index }) => {
                if (!exactLinkMatches.has(index)) return;
                const sId = getId(link.source);
                const tId = getId(link.target);
                if (sId) visibleNodeIds.add(sId);
                if (tId) visibleNodeIds.add(tId);
            });
        }

        this.context.save();
        this.context.clearRect(0, 0, this.width, this.height);
        this.context.translate(transform.x, transform.y);
        this.context.scale(transform.k, transform.k);
        const nodeRadius = game.settings.get("fang", "tokenSize") || 33;

        // --- Draw grouping areas behind links and nodes ---
        // An area is only drawn in the matching grouping view, for both factions and
        // locations.
        //
        // The area is a box around wherever the members currently sit — but the physics
        // does not know about groups, it spreads people by links and repulsion. With
        // scattered members two boxes overlap even when they share no member at all: one
        // person in the corner stretches their group across the whole canvas. The box
        // would claim an order that does not exist outside the view.
        // Inside the grouping view the members are pulled together, so the area around
        // them is honest — and separate groups no longer overlap.
        const shownGrouping = this._effectiveGroupingMode();
        const gruppenBereiche = shownGrouping === "zone"
            ? (this.graphData.zones || [])
                .map(z => this._normalizeZone(z))
                .filter(z => this._canUserSeeZone(z))
                .map(z => ({ gruppe: z, mitglieder: visibleNodes.filter(n => n.zoneId === z.id) }))
            : shownGrouping === "faction"
                ? (this.graphData.factions || [])
                    .map(f => this._normalizeFaction(f))
                    .filter(f => this._isFactionVisibleToCurrentUser(f))
                    .map(f => ({ gruppe: f, mitglieder: visibleNodes.filter(n => n.factionId === f.id) }))
                : [];

        gruppenBereiche.forEach(({ gruppe, mitglieder }) => {
            if (!mitglieder.length) return;
            const points = mitglieder.map(node => renderPos[node.id]).filter(Boolean);
            if (!points.length) return;
            const pad = Math.max(70, nodeRadius * 2.4);
            let minX = Math.min(...points.map(p => p.x)) - pad;
            let maxX = Math.max(...points.map(p => p.x)) + pad;
            let minY = Math.min(...points.map(p => p.y)) - pad;
            let maxY = Math.max(...points.map(p => p.y)) + pad;
            // Clamp the box to the group's grid cell. A member can drift to the cell edge,
            // but the box stops at the boundary — so two areas can never overlap, whatever
            // the physics does. This is what lets the ring stay wide enough to breathe.
            const cell = this._groupingCells?.get(gruppe.id);
            if (cell) {
                minX = Math.max(minX, cell.x0);
                maxX = Math.min(maxX, cell.x1);
                minY = Math.max(minY, cell.y0);
                maxY = Math.min(maxY, cell.y1);
            }
            if (maxX <= minX || maxY <= minY) return;
            const farbe = gruppe.color || "#d4af37";
            // Hovering a legend row lifts that faction's box out of the rest.
            const gedimmt = this._hoveredFactionId && this._hoveredFactionId !== gruppe.id;
            const betont = this._hoveredFactionId === gruppe.id;

            this.context.save();
            this.context.globalAlpha = gedimmt ? 0.05 : (betont ? 0.26 : 0.16);
            this.context.fillStyle = farbe;
            this.context.strokeStyle = farbe;
            this.context.lineWidth = betont ? 3 : 2;
            this.context.setLineDash([10, 8]);
            this.context.beginPath();
            this.context.roundRect(minX, minY, maxX - minX, maxY - minY, 18);
            this.context.fill();
            this.context.globalAlpha = gedimmt ? 0.18 : (betont ? 0.95 : 0.55);
            this.context.stroke();
            this.context.setLineDash([]);
            this.context.font = `bold ${Math.max(13, nodeRadius / 2.4)}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
            this.context.fillStyle = farbe;
            this.context.textAlign = "left";
            this.context.textBaseline = "top";
            this.context.fillText((shownGrouping === "zone" ? this._zoneName(gruppe) : gruppe.name) || "", minX + 14, minY + 10);
            this.context.restore();
        });

        // --- Draw Direct Faction Member Links (Ring Topology + Adaptive Rendering) ---
        // Drawing these FIRST ensures they are UNDERNEATH regular links and nodes
        if (this.graphData.showFactionLines !== false && this.graphData.factions && this.graphData.factions.length > 0) {
            // Build a set of existing regular link pairs for overlap detection
            const regularLinkPairs = new Set();
            visibleLinks.forEach(({ link: l }) => {
                const sId = this._getLinkEndpointId(l.source);
                const tId = this._getLinkEndpointId(l.target);
                regularLinkPairs.add(sId < tId ? `${sId} - ${tId}` : `${tId} - ${sId}`);
            });

            this.graphData.factions.forEach(faction => {
                faction = this._normalizeFaction(faction);
                if (!this._shouldShowFactionLinesToCurrentUser(faction)) return;
                const members = visibleNodes.filter(n => this._nodeBelongsToFaction(n, faction.id));
                if (members.length < 2) return;

                // 1. Calculate Centroid for sorting
                let cx = 0, cy = 0;
                members.forEach(m => {
                    const pos = renderPos[m.id];
                    cx += pos.x;
                    cy += pos.y;
                });
                cx /= members.length;
                cy /= members.length;

                // 2. Sort members by angle to create a clean perimeter ring
                const sortedMembers = [...members].sort((a, b) => {
                    const posA = renderPos[a.id];
                    const posB = renderPos[b.id];
                    return Math.atan2(posA.y - cy, posA.x - cx) - Math.atan2(posB.y - cy, posB.x - cx);
                });

                this.context.save();
                this.context.setLineDash([8, 8]);
                this.context.strokeStyle = faction.color || "#ffffff";
                this.context.lineCap = "round";

                // How loud should this faction be?
                //  - hovering its legend row: this one loud, the others almost gone. That is
                //    the point of the legend hover — pick one faction out of the tangle.
                //  - hovering a character: factions it touches stay up, the rest step back.
                //  - otherwise: normal.
                const isolierteFraktion = this._hoveredFactionId;
                let hoverFactor = 1;
                if (isolierteFraktion) {
                    hoverFactor = isolierteFraktion === faction.id ? 1 : 0.12;
                } else if (hoveredNodeId) {
                    const hasRelevantMember = members.some(m => connectedNodeIds.has(m.id));
                    hoverFactor = hasRelevantMember ? 0.9 : 0.15;
                }
                const hervorgehoben = isolierteFraktion === faction.id;

                // A coloured halo under the line lifts it off the background and out from
                // under the relationship lines. Only for the picked faction — on all of them
                // at once it would be the same mush the lines already were.
                if (hervorgehoben) {
                    this.context.shadowColor = faction.color || "#ffffff";
                    this.context.shadowBlur = 14;
                }

                for (let i = 0; i < sortedMembers.length; i++) {
                    const node1 = sortedMembers[i];
                    const node2 = sortedMembers[(i + 1) % sortedMembers.length];
                    if (isolateSearch && (!visibleNodeIds.has(node1.id) || !visibleNodeIds.has(node2.id))) continue;

                    const m1 = renderPos[node1.id];
                    const m2 = renderPos[node2.id];
                    if (!m1 || !m2) continue;

                    const pairKey = node1.id < node2.id ? `${node1.id} - ${node2.id}` : `${node2.id} - ${node1.id}`;
                    const hasRegularLink = regularLinkPairs.has(pairKey);

                    if (hasRegularLink) {
                        // Adaptive glow: a wider trail behind the existing relationship line.
                        // This is the common case — faction members tend to be related — so it
                        // has to hold its own under a solid line drawn on top of it.
                        this.context.lineWidth = hervorgehoben ? 16 : 11;
                        this.context.globalAlpha = (hervorgehoben ? 0.75 : 0.5) * hoverFactor;
                    } else {
                        // Sharp default: dashed line, on its own against the background.
                        this.context.lineWidth = hervorgehoben ? 4.5 : 3;
                        this.context.globalAlpha = (hervorgehoben ? 1 : 0.9) * hoverFactor;
                    }

                    this.context.beginPath();
                    this.context.moveTo(m1.x, m1.y);
                    this.context.lineTo(m2.x, m2.y);
                    this.context.stroke();
                }
                this.context.restore();
            });
        }
        // ----------------------------------------------------
        // ----------------------------------------------------

        // Draw Links
        this.context.lineWidth = 2;
        this.context.strokeStyle = "#888";
        const linkFontSize = Math.max(12, Math.floor(nodeRadius / 2.5));
        this.context.font = `${linkFontSize}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
        this.context.textAlign = "center";
        this.context.textBaseline = "middle";

        this._linkCounts = {};
        visibleLinks.forEach(({ link, index }) => {
            const sId = this._getLinkEndpointId(link?.source);
            const tId = this._getLinkEndpointId(link?.target);
            if (!sId || !tId) return;
            const pairKey = sId < tId ? `${sId} - ${tId}` : `${tId} - ${sId}`;

            if (!this._linkCounts[pairKey]) {
                this._linkCounts[pairKey] = { total: 0, links: [] };
            }
            this._linkCounts[pairKey].total++;
            this._linkCounts[pairKey].links.push(index);
            link.pairKey = pairKey;
        });

        const labelsToDraw = [];

        visibleLinks.forEach(({ link, index: i }) => {
            const sIdRaw = this._getLinkEndpointId(link?.source);
            const tIdRaw = this._getLinkEndpointId(link?.target);
            if (!sIdRaw || !tIdRaw) return;
            const pairInfo = this._linkCounts[link.pairKey];
            if (!pairInfo) return;
            const linkIndex = pairInfo.links.indexOf(i);
            const totalParams = pairInfo.total;

            const showLinkInIsolate = exactLinkMatches.has(i)
                || (visibleNodeIds.has(sIdRaw) && visibleNodeIds.has(tIdRaw) && exactNodeMatches.has(sIdRaw) && exactNodeMatches.has(tIdRaw));
            if (isolateSearch && !showLinkInIsolate) return;

            const sPos = renderPos[sIdRaw];
            const tPos = renderPos[tIdRaw];
            if (!sPos || !tPos) return;

            const dx = tPos.x - sPos.x;
            const dy = tPos.y - sPos.y;
            const dist = Math.sqrt(dx * dx + dy * dy) || 1;
            const midX = (sPos.x + tPos.x) / 2;
            const midY = (sPos.y + tPos.y) / 2;

            let ctrlX, ctrlY, labelX, labelY;

            const sId = sIdRaw;
            const tId = tIdRaw;
            const isRelevantLink = hoveredNodeId ? (sId === hoveredNodeId || tId === hoveredNodeId) : true;

            this.context.save();
            this.context.globalAlpha = isRelevantLink ? 1.0 : 0.15;

            this.context.lineWidth = 2;
            const relationshipType = this._getRelationshipType(link.relationshipType);
            const linkColor = relationshipType?.color || "#888";
            this.context.strokeStyle = linkColor;
            if (relationshipType?.dash) {
                this.context.setLineDash(relationshipType.dash.split(",").map(v => Number(v.trim())).filter(v => Number.isFinite(v) && v > 0));
            } else {
                this.context.setLineDash([]);
            }

            const arrowSize = 10;

            const drawArrowhead = (context, x, y, angle) => {
                context.save();
                context.translate(x, y);
                context.rotate(angle);
                context.beginPath();
                context.moveTo(0, 0);
                context.lineTo(-arrowSize, arrowSize / 2);
                context.lineTo(-arrowSize, -arrowSize / 2);
                context.closePath();
                context.fillStyle = linkColor;
                context.fill();
                context.restore();
            };

            const getNodeBoundOffset = (node, rayAngle) => {
                let R = nodeRadius + 2;
                this.context.font = "bold 15px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif";
                const tWidth = Math.max(this.context.measureText(this._getSafeNodeName(node)).width, 40);
                const halfW = (tWidth / 2) + 12;
                const topY = nodeRadius - 10;
                const bottomY = nodeRadius + (!this._isNodeHiddenForUser(node) && node.role ? 42 : 28);

                const vx = Math.cos(rayAngle);
                const vy = Math.sin(rayAngle);

                if (vy > 0) {
                    const t_bottom = bottomY / vy;
                    if (Math.abs(t_bottom * vx) <= halfW) return Math.max(R, t_bottom);
                }
                if (vx !== 0) {
                    const t_side = halfW / Math.abs(vx);
                    const y_hit = t_side * vy;
                    if (y_hit >= topY && y_hit <= bottomY) return Math.max(R, t_side);
                }
                return R;
            };

            if (totalParams === 1) {
                ctrlX = midX;
                ctrlY = midY;

                let angle = Math.atan2(dy, dx);
                const offsetTarget = getNodeBoundOffset(link.target, angle + Math.PI);
                const offsetSource = getNodeBoundOffset(link.source, angle);

                const sourceX = sPos.x;
                const sourceY = sPos.y;
                const targetX = link.directional ? tPos.x - Math.cos(angle) * offsetTarget : tPos.x;
                const targetY = link.directional ? tPos.y - Math.sin(angle) * offsetTarget : tPos.y;

                labelX = sourceX + (targetX - sourceX) * 0.5;
                labelY = sourceY + (targetY - sourceY) * 0.5;

                this.context.beginPath();
                this.context.moveTo(sourceX, sourceY);

                let dTX = link.directional ? targetX - Math.cos(angle) * (arrowSize - 3) : targetX;
                let dTY = link.directional ? targetY - Math.sin(angle) * (arrowSize - 3) : targetY;

                this.context.lineTo(dTX, dTY);
                this.context.stroke();

                if (link.directional) drawArrowhead(this.context, targetX, targetY, angle);
            } else {
                let offsetMultiplier = 0;
                if (totalParams % 2 === 0) {
                    offsetMultiplier = (linkIndex % 2 === 0 ? 1 : -1) * (Math.floor(linkIndex / 2) + 0.5);
                } else {
                    if (linkIndex !== 0) {
                        offsetMultiplier = (linkIndex % 2 === 0 ? 1 : -1) * Math.floor((linkIndex + 1) / 2);
                    }
                }

                const spreadDistance = 12 + (dist * 0.05) + (totalParams * 4); // Aesthetic Tighter curves
                const finalOffset = offsetMultiplier * spreadDistance;

                const nx = -dy / dist, ny = dx / dist;
                const isCanonical = this._getLinkEndpointId(link.source) < this._getLinkEndpointId(link.target);
                const fNx = isCanonical ? nx : -nx, fNy = isCanonical ? ny : -ny;

                ctrlX = midX + fNx * finalOffset * 2;
                ctrlY = midY + fNy * finalOffset * 2;

                let targetAngle = Math.atan2(tPos.y - ctrlY, tPos.x - ctrlX);
                let sourceAngle = Math.atan2(ctrlY - sPos.y, ctrlX - sPos.x);

                const offsetTarget = getNodeBoundOffset(link.target, targetAngle + Math.PI);
                const offsetSource = getNodeBoundOffset(link.source, sourceAngle);

                const sourceX = sPos.x;
                const sourceY = sPos.y;
                const targetX = link.directional ? tPos.x - Math.cos(targetAngle) * offsetTarget : tPos.x;
                const targetY = link.directional ? tPos.y - Math.sin(targetAngle) * offsetTarget : tPos.y;

                const t1 = offsetSource / Math.max(dist, 1);
                const t2 = 1.0 - (offsetTarget / Math.max(dist, 1));

                const minStep = 45 / Math.max(dist, 1);
                const staggerStep = Math.min(0.2, Math.max(0.12, minStep));
                const stagger = (linkIndex - (totalParams - 1) / 2) * staggerStep;
                const tMid = Math.min(Math.max((t1 + t2) / 2 + stagger, 0.3), 0.7);

                const u = 1.0 - tMid;
                labelX = (u * u) * sPos.x + 2 * u * tMid * ctrlX + (tMid * tMid) * tPos.x;
                labelY = (u * u) * sPos.y + 2 * u * tMid * ctrlY + (tMid * tMid) * tPos.y;

                // Removed forced nudge to keep labels perfectly centered on the line by default

                this.context.beginPath();
                this.context.moveTo(sourceX, sourceY);

                let dTX = link.directional ? targetX - Math.cos(targetAngle) * (arrowSize - 3) : targetX;
                let dTY = link.directional ? targetY - Math.sin(targetAngle) * (arrowSize - 3) : targetY;

                this.context.quadraticCurveTo(ctrlX, ctrlY, dTX, dTY);
                this.context.stroke();

                if (link.directional) drawArrowhead(this.context, targetX, targetY, targetAngle);
            }
            this.context.setLineDash([]);

            if (link.label) {
                const linkFontSize = Math.max(12, Math.floor(nodeRadius / 2.5));
                this.context.font = `${linkFontSize}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
                const met = this.context.measureText(link.label);
                labelsToDraw.push({
                    text: link.label, x: labelX, y: labelY,
                    w: met.width + 10, h: linkFontSize + 6, fs: linkFontSize,
                    alpha: this.context.globalAlpha
                });
            }
            this.context.restore();
        });

        // Inter-pair Label Collision Repulsion (12 iterations for stability)
        for (let iter = 0; iter < 12; iter++) {
            for (let i = 0; i < labelsToDraw.length; i++) {
                const a = labelsToDraw[i];
                for (let j = i + 1; j < labelsToDraw.length; j++) {
                    const b = labelsToDraw[j];
                    const dx = a.x - b.x, dy = a.y - b.y;
                    const hD = (a.w + b.w) / 2 + 2, vD = (a.h + b.h) / 2 + 2;

                    if (Math.abs(dx) < hD && Math.abs(dy) < vD) {
                        const overlapX = hD - Math.abs(dx), overlapY = vD - Math.abs(dy);
                        if (overlapX < overlapY) {
                            const push = overlapX * (dx > 0 ? 1 : -1) * 0.5;
                            a.x += push; b.x -= push;
                        } else {
                            const push = overlapY * (dy > 0 ? 1 : -1) * 0.5;
                            a.y += push; b.y -= push;
                        }
                    }
                }
            }
        }

        // Draw Labels at resolved positions
        labelsToDraw.forEach(l => {
            this.context.save();
            this.context.globalAlpha = l.alpha;
            this.context.font = `${l.fs}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
            this.context.fillStyle = "#ffffff";
            this.context.beginPath();
            this.context.roundRect(l.x - l.w / 2, l.y - l.h / 2, l.w, l.h, 4);
            this.context.fill();
            this.context.lineWidth = 1;
            this.context.strokeStyle = "#dcd6cc";
            this.context.stroke();
            this.context.fillStyle = "#1a1a1a";
            this.context.fillText(l.text, l.x, l.y);
            this.context.restore();
        });

        // --- Condition Constants (from project palette) ---
        const FANG_CONDITIONS = {
            deceased: { color: "#3d3d3d", icon: "\uf54c" }, // fa-skull
            missing: { color: "#4a6a8a", icon: "\uf059" }, // fa-question-circle
            captured: { color: "#8B0000", icon: "\uf0c1" }, // fa-link
            questgiver: { color: "#D4AF37", icon: "\uf70e" }  // fa-scroll
        };

        // Draw Nodes
        const radius = game.settings.get("fang", "tokenSize") || 33;
        const isGM = game.user.isGM;
        const drawUnknownContactIcon = (context, x, y, size) => {
            const scale = size / 32;

            context.save();
            context.fillStyle = "rgba(232, 224, 212, 0.94)";

            // Anonymous contact silhouette: head plus shoulders.
            context.beginPath();
            context.arc(x - 4 * scale, y - 6 * scale, 6 * scale, 0, Math.PI * 2);
            context.fill();

            context.beginPath();
            context.moveTo(x - 17 * scale, y + 13 * scale);
            context.bezierCurveTo(x - 14 * scale, y + 3 * scale, x - 8 * scale, y + 1 * scale, x - 4 * scale, y + 1 * scale);
            context.bezierCurveTo(x + 5 * scale, y + 1 * scale, x + 11 * scale, y + 5 * scale, x + 13 * scale, y + 14 * scale);
            context.closePath();
            context.fill();

            // Question mark on top makes the token read as an unknown person, not just hidden.
            context.font = `900 ${Math.max(9, size * 0.55)}px "Signika", "Palatino Linotype", serif`;
            context.textAlign = "center";
            context.textBaseline = "middle";
            context.lineWidth = Math.max(1.5, 2 * scale);
            context.strokeStyle = "rgba(10, 12, 18, 0.95)";
            context.fillStyle = "rgba(255, 244, 203, 0.98)";
            context.strokeText("?", x + 9 * scale, y - 5 * scale);
            context.fillText("?", x + 9 * scale, y - 5 * scale);

            context.restore();
        };

        visibleNodes.forEach(node => {
            const pos = renderPos[node.id];
            const isHidden = node.hidden && !isGM;
            const conditions = node.conditions || [];
            const isDeceased = conditions.includes("deceased");
            const isMissing = conditions.includes("missing");
            if (isolateSearch && !visibleNodeIds.has(node.id)) return;

            const isRelevantNode = hoveredNodeId ? connectedNodeIds.has(node.id) : true;

            this.context.save();
            this.context.globalAlpha = isRelevantNode ? 1.0 : 0.15;

            // --- Condition: Missing -> halbtransparent ---
            if (isMissing) {
                this.context.globalAlpha *= 0.5;
            }

            // -----------------------------
            // The primary one still drives the icon badge; the whole list drives the ring.
            const faction = node.factionId ? factionsById.get(node.factionId) : null;
            const visibleFaction = this._isFactionVisibleToCurrentUser(faction) ? faction : null;
            const visibleFactions = this._getNodeFactionIds(node)
                .map(id => factionsById.get(id))
                .filter(f => f && this._isFactionVisibleToCurrentUser(f));

            // --- Draw Center (Boss) Aura ---
            if (node.isCenter) {
                this._tokenPath(node, pos.x, pos.y, radius + 2);
                this.context.strokeStyle = `rgba(${auraR}, ${auraG}, ${auraB}, 0.8)`;
                this.context.lineWidth = 4;
                this.context.shadowBlur = 15;
                this.context.shadowColor = `rgba(${auraR}, ${auraG}, ${auraB}, 1)`;
                this.context.stroke();
                this.context.shadowBlur = 0;
            }

            // Search highlight ring for exact node matches
            if (searchActive && exactNodeMatches.has(node.id)) {
                this._tokenPath(node, pos.x, pos.y, radius + 8);
                this.context.strokeStyle = "rgba(212, 175, 55, 0.95)";
                this.context.lineWidth = 3;
                this.context.shadowBlur = 14;
                this.context.shadowColor = "rgba(212, 175, 55, 0.85)";
                this.context.stroke();
                this.context.shadowBlur = 0;
            }

            // QuickConnect source marker: keep the workflow visible without notification spam.
            if (this._quickConnectMode && this._quickConnectSourceId === node.id) {
                this._tokenPath(node, pos.x, pos.y, radius + 12);
                this.context.strokeStyle = "rgba(36, 83, 143, 0.95)";
                this.context.lineWidth = 4;
                this.context.setLineDash([8, 5]);
                this.context.shadowBlur = 16;
                this.context.shadowColor = "rgba(36, 83, 143, 0.65)";
                this.context.stroke();
                this.context.setLineDash([]);
                this.context.shadowBlur = 0;
            }
            // -----------------------------

            // --- Draw Token Image ---
            // Apply visual filters for conditions and hidden state
            const needsFilter = isDeceased || isHidden;
            if (needsFilter) {
                const filters = [];
                if (isDeceased) filters.push("grayscale(1)");
                if (isHidden) filters.push("blur(10px) brightness(0.65)");
                this.context.filter = filters.join(" ");
            }

            // A hidden character's real portrait stays off a player's canvas: blurred and darkened
            // it still shows hair, colours and outline. The dark overlay and the unknown icon below
            // are drawn instead.
            if (!isHidden && node.imgElement && node.imgElement.complete && node.imgElement.naturalWidth !== 0) {
                // Clip the portrait to a circle. Everything drawn around a token is round —
                // the centre aura, the search ring, the faction ring, the hidden overlay —
                // but portraits are whatever the actor happens to use, and a square one
                // pokes its corners out from under every one of those rings.
                this.context.save();
                this._tokenPath(node, pos.x, pos.y, radius);
                this.context.clip();
                // The ground under the picture, seen only where the picture is transparent.
                const ground = this._nodeBackground(node);
                if (ground) {
                    if (ground.inner === ground.outer) {
                        this.context.fillStyle = ground.inner;
                    } else {
                        const gradient = this.context.createRadialGradient(pos.x - radius * 0.25, pos.y - radius * 0.3, radius * 0.05, pos.x, pos.y, radius);
                        gradient.addColorStop(0, ground.inner);
                        gradient.addColorStop(1, ground.outer);
                        this.context.fillStyle = gradient;
                    }
                    this.context.fillRect(pos.x - radius, pos.y - radius, radius * 2, radius * 2);
                }
                // Only the part of the picture that is the picture: a ring token's border for
                // the ring, or a cut set by hand, would otherwise leave a small face in a big circle.
                const view = this._nodeImageView(node, node.imgElement._fangSrc);
                if (view) {
                    const { sx, sy, side } = this._imageSourceRect(view, node.imgElement.naturalWidth, node.imgElement.naturalHeight);
                    this.context.drawImage(node.imgElement, sx, sy, side, side, pos.x - radius, pos.y - radius, radius * 2, radius * 2);
                } else {
                    this.context.drawImage(node.imgElement, pos.x - radius, pos.y - radius, radius * 2, radius * 2);
                }
                this.context.restore();
                // --- FANG's own token ring, at the edge of the picture ---
                // Filters (hidden, deceased) belong to the picture, not to the frame around it.
                const tokenRing = this._nodeRing(node);
                if (tokenRing) {
                    this.context.save();
                    this.context.filter = "none";
                    this._tokenPath(node, pos.x, pos.y, Math.max(1, radius - tokenRing.width / 2));
                    this.context.lineWidth = tokenRing.width;
                    this.context.strokeStyle = tokenRing.color;
                    this.context.stroke();
                    this.context.restore();
                }
            } else {
                this._tokenPath(node, pos.x, pos.y, radius);
                this.context.fillStyle = "#b91c1c";
                this.context.fill();
                this.context.lineWidth = 3;
                this.context.strokeStyle = "#d97706";
                this.context.stroke();
            }

            // Reset filter after token image
            if (needsFilter) {
                this.context.filter = "none";
            }

            // --- Faction tint on the token ring ---
            // Faction lines are the primary display; this tints the ring in the faction
            // colour as a second, quieter cue so membership stays readable when the lines
            // get lost among the relationships. Tied to the same toggle as the lines, so
            // "faction display off" really means off.
            // Sits just inside the portrait edge: everything else drawn around a token is
            // a circle, and the outward radii are taken — the centre aura owns radius+2,
            // the search ring radius+8, the QuickConnect marker radius+12.
            // globalAlpha is inherited on purpose. It already encodes focus and the
            // "missing" condition; overriding it here made faded-out characters light up.
            // One arc per faction instead of one full circle. With a single faction the two
            // are indistinguishable, which is the point: nothing changes for anyone who never
            // assigns a second one. The gaps are what makes three colours read as three
            // memberships rather than as a decorative gradient.
            if (visibleFactions.length && !isHidden && this.graphData.showFactionLines !== false) {
                const ringRadius = Math.max(2, radius - 2 - (this._nodeRing(node)?.width ?? 0));
                this.context.save();
                this.context.lineWidth = 3;
                if (visibleFactions.length === 1) {
                    this._tokenPath(node, pos.x, pos.y, ringRadius);
                    this.context.strokeStyle = visibleFactions[0].color || "#d4af37";
                    this.context.stroke();
                } else {
                    const step = (Math.PI * 2) / visibleFactions.length;
                    // A fixed gap in radians would swallow the segment itself once a character
                    // joins six factions, so it shrinks with the slice and never takes more
                    // than a fifth of it.
                    const gap = Math.min(0.12, step * 0.2);
                    visibleFactions.forEach((f, i) => {
                        // Start at the top: the first faction is the primary one, and the eye
                        // looks there first.
                        const from = -Math.PI / 2 + i * step + gap / 2;
                        this.context.beginPath();
                        this.context.arc(pos.x, pos.y, ringRadius, from, from + step - gap);
                        this.context.strokeStyle = f.color || "#d4af37";
                        this.context.stroke();
                    });
                }
                this.context.restore();
            }

            // --- Pin marker ---
            // A pinned character sits still while everything else drifts. Without a mark
            // that reads as a bug rather than a decision. Upper right, outside the faction
            // ring, GM-side only — players never place anyone.
            //
            // Drawn as a thumbtack seen from the side, not a dot: a dot says "there is
            // something here" and nothing more — the first person to see one asked what it
            // meant, which is the whole answer on whether a dot was enough. Drawn rather
            // than typed as an icon glyph, because that would depend on the icon font being
            // loaded and canvas-ready, which is not guaranteed.
            if (node.pinned && !isHidden && game.user.isGM) {
                const px = pos.x + radius * 0.72, py = pos.y - radius * 0.72;
                const gold = "rgba(212, 175, 55, 0.95)";
                this.context.save();

                // Dark disc so the tack reads on any portrait.
                this.context.beginPath();
                this.context.arc(px, py, 8, 0, Math.PI * 2);
                this.context.fillStyle = "rgba(24, 28, 38, 0.92)";
                this.context.fill();
                this.context.lineWidth = 1.2;
                this.context.strokeStyle = "rgba(212, 175, 55, 0.55)";
                this.context.stroke();

                this.context.translate(px, py);
                this.context.rotate(-Math.PI / 8);   // slight tilt, like a real tack
                this.context.strokeStyle = gold;
                this.context.fillStyle = gold;
                this.context.lineCap = "round";

                // Head (the flat disc you press)
                this.context.beginPath();
                this.context.lineWidth = 2.6;
                this.context.moveTo(-3.2, -3.4);
                this.context.lineTo(3.2, -3.4);
                this.context.stroke();
                // Shaft
                this.context.beginPath();
                this.context.lineWidth = 1.6;
                this.context.moveTo(0, -3.4);
                this.context.lineTo(0, 1.2);
                this.context.stroke();
                // Point
                this.context.beginPath();
                this.context.moveTo(-1.5, 1.2);
                this.context.lineTo(1.5, 1.2);
                this.context.lineTo(0, 4.2);
                this.context.closePath();
                this.context.fill();

                this.context.restore();
            }

            // Soft dark overlay for hidden tokens (obscure but keep silhouette)
            if (isHidden) {
                this._tokenPath(node, pos.x, pos.y, radius);
                this.context.fillStyle = "rgba(10, 12, 18, 0.72)";
                this.context.fill();
                this.context.lineWidth = 2;
                this.context.strokeStyle = "rgba(212, 175, 55, 0.55)";
                this.context.stroke();
                drawUnknownContactIcon(this.context, pos.x, pos.y, Math.max(28, radius * 1.05));
            }

            // --- Faction Icon (Top-Left corner) ---
            if (visibleFaction && visibleFaction.icon && !isHidden) {
                if (!this._iconCache) this._iconCache = {};
                let img = this._iconCache[visibleFaction.icon];
                if (!img) {
                    img = new Image();
                    img.src = visibleFaction.icon;
                    this._iconCache[visibleFaction.icon] = img;
                }

                if (img.complete && img.naturalWidth > 0) {
                    const iconSize = 24;
                    const offset = radius * 0.7;
                    this.context.drawImage(img, pos.x - offset - iconSize / 2, pos.y - offset - iconSize / 2, iconSize, iconSize);
                }
            }

            this.context.restore();

            // --- Condition Badges (drawn AFTER restore so token effects don't leak) ---
            if (conditions.length > 0) {
                const badgeRadius = 10;
                conditions.forEach((cond, ci) => {
                    const condDef = FANG_CONDITIONS[cond];
                    if (!condDef) return;
                    const angle = -Math.PI / 2 + (ci - (conditions.length - 1) / 2) * 0.55;
                    const bx = pos.x + Math.cos(angle) * (radius + badgeRadius + 2);
                    const by = pos.y + Math.sin(angle) * (radius + badgeRadius + 2);

                    // Badge circle background
                    this.context.beginPath();
                    this.context.arc(bx, by, badgeRadius, 0, Math.PI * 2);
                    this.context.fillStyle = condDef.color;
                    this.context.fill();
                    this.context.lineWidth = 1.5;
                    // Icon Style (FontAwesome)
                    this.context.fillStyle = "#e8e0d4";
                    this.context.font = '900 13px "Font Awesome 6 Pro", "Font Awesome 6 Free", "FontAwesome"';
                    this.context.textAlign = "center";
                    this.context.textBaseline = "middle";
                    this.context.fillText(condDef.icon, bx, by);
                });
            }

            // --- GM Hidden Indicator Badge ---
            if (node.hidden && isGM) {
                const hbx = pos.x - radius - 4;
                const hby = pos.y - radius - 4;
                this.context.beginPath();
                this.context.arc(hbx, hby, 9, 0, Math.PI * 2);
                this.context.fillStyle = "rgba(80, 70, 100, 0.85)";
                this.context.fill();
                this.context.lineWidth = 1;
                this.context.strokeStyle = "rgba(255,255,255,0.15)";
                this.context.stroke();

                drawUnknownContactIcon(this.context, hbx, hby, 14);
            }

            // --- Determine displayed name ---
            const isPlayerView = !isGM;
            let shownName;
            let shownRole;
            if (node.hidden && isPlayerView) {
                shownName = node.displayName || game.i18n.localize("FANG.Dropdowns.Unknown");
                shownRole = null; // Hide role for hidden tokens
            } else {
                shownName = node.name;
                shownRole = node.role;
            }

            // Draw Label Background for readability
            const nodeFontSize = 15;
            const roleFontSize = 12;
            this.context.font = `bold ${nodeFontSize}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
            const metrics = this.context.measureText(shownName);
            let textWidth = Math.max(metrics.width, 40);

            let roleTextWidth = 0;
            if (shownRole) {
                this.context.font = `italic ${roleFontSize}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
                roleTextWidth = this.context.measureText(shownRole).width;
                textWidth = Math.max(textWidth, roleTextWidth);
            }

            const textHeight = shownRole ? 36 : 22;
            const labelYOffset = radius + (shownRole ? 18 : 11);

            this.context.fillStyle = "rgba(0, 0, 0, 0.8)";
            this.context.beginPath();
            this.context.roundRect(pos.x - textWidth / 2 - 6, pos.y + labelYOffset - textHeight / 2, textWidth + 12, textHeight, 6);
            this.context.fill();

            // Gold border for text box
            this.context.lineWidth = 1.5;
            this.context.strokeStyle = "#d4af37";
            this.context.stroke();

            // Draw Node Name Text
            this.context.font = `bold ${nodeFontSize}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
            this.context.fillStyle = "#ffffff";
            this.context.textAlign = "center";
            this.context.textBaseline = "middle";
            this.context.fillText(shownName, pos.x, pos.y + labelYOffset - (shownRole ? 7 : 0));

            // Draw Role Text
            if (shownRole) {
                this.context.font = `italic ${roleFontSize}px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif`;
                this.context.fillStyle = "#dcd6cc";
                this.context.fillText(shownRole, pos.x, pos.y + labelYOffset + 8);
            }
        });


        // ------------------------------------------

        this.context.restore();

        // --- Draw Faction Legend (Bottom-Right) ---
        if (this.graphData.showFactionLegend !== false && visibleLegendFactions.length > 0) {
            this.context.save();
            const padding = 10;
            const itemHeight = 30;
            const iconSize = 20;
            const legendWidth = 180;
            const legendHeight = (visibleLegendFactions.length * itemHeight) + (padding * 2);

            const startX = this.width - legendWidth - 20;
            const startY = this.height - legendHeight - 20;

            // Background Box
            this.context.fillStyle = "rgba(0, 0, 0, 0.7)";
            this.context.strokeStyle = "#d4af37";
            this.context.lineWidth = 1.5;
            this.context.beginPath();
            this.context.roundRect(startX, startY, legendWidth, legendHeight, 8);
            this.context.fill();
            this.context.stroke();

            // Legend Items
            this.context.textAlign = "left";
            this.context.textBaseline = "middle";
            this.context.font = "bold 13px 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif";

            // Remember where each entry sits so the hover handler can hit-test it. The
            // legend is drawn after restore(), i.e. in screen coordinates, so these are
            // directly comparable to mouse position — no transform maths needed.
            this._legendHitAreas = [];

            visibleLegendFactions.forEach((f, i) => {
                const itemY = startY + padding + (i * itemHeight) + (itemHeight / 2);
                this._legendHitAreas.push({
                    id: f.id,
                    x: startX, y: itemY - itemHeight / 2,
                    w: legendWidth, h: itemHeight
                });

                const istGehovert = this._hoveredFactionId === f.id;
                if (istGehovert) {
                    // Mark the row so it is obvious which faction the graph is highlighting.
                    this.context.save();
                    this.context.beginPath();
                    this.context.roundRect(startX + 3, itemY - itemHeight / 2 + 2, legendWidth - 6, itemHeight - 4, 5);
                    this.context.fillStyle = f.color || "#d4af37";
                    this.context.globalAlpha = 0.28;
                    this.context.fill();
                    this.context.globalAlpha = 0.9;
                    this.context.lineWidth = 1;
                    this.context.strokeStyle = f.color || "#d4af37";
                    this.context.stroke();
                    this.context.restore();
                }

                // Draw Icon or Color Circle
                if (f.icon) {
                    if (!this._iconCache) this._iconCache = {};
                    let img = this._iconCache[f.icon];
                    if (!img) {
                        img = new Image();
                        img.src = f.icon;
                        this._iconCache[f.icon] = img;
                    }
                    if (img.complete && img.naturalWidth > 0) {
                        this.context.drawImage(img, startX + padding, itemY - iconSize / 2, iconSize, iconSize);
                    } else {
                        // Temp fallback color dot if image not loaded
                        this.context.beginPath();
                        this.context.arc(startX + padding + iconSize / 2, itemY, iconSize / 3, 0, Math.PI * 2);
                        this.context.fillStyle = f.color || "#ffffff";
                        this.context.fill();
                    }
                } else {
                    this.context.beginPath();
                    this.context.arc(startX + padding + iconSize / 2, itemY, iconSize / 3, 0, Math.PI * 2);
                    this.context.fillStyle = f.color || "#ffffff";
                    this.context.fill();
                }

                // Name Text
                this.context.fillStyle = "#ffffff";
                const textX = startX + padding + iconSize + 10;
                // Clip text if it's too long
                const maxWidth = legendWidth - (padding * 2) - iconSize - 10;
                let name = f.name;
                if (this.context.measureText(name).width > maxWidth) {
                    while (name.length > 0 && this.context.measureText(name + "...").width > maxWidth) {
                        name = name.slice(0, -1);
                    }
                    name += "...";
                }
                this.context.fillText(name, textX, itemY);
            });

            this.context.restore();
        } else {
            this._legendHitAreas = [];
        }

        // Extensions draw last, on top of everything, in canvas coordinates.
        Hooks.callAll("fang.draw", this, { visibleNodes, renderPos, isGM, radius });
    }

    /**
     * Which legend row is the pointer over? Screen coordinates, see _legendHitAreas.
     * @returns {string|null} faction id, or null
     */
    _factionAtLegendPoint(screenX, screenY) {
        for (const area of this._legendHitAreas ?? []) {
            if (screenX >= area.x && screenX <= area.x + area.w &&
                screenY >= area.y && screenY <= area.y + area.h) return area.id;
        }
        return null;
    }

    dragSubject(event) {
        const radius = game.settings.get("fang", "tokenSize") || 33;
        let s2 = (radius + 10) * (radius + 10) * this.transform.k; // Increased drag target slop 
        let subject = null;
        let x = this.transform.invertX(event.x);
        let y = this.transform.invertY(event.y);

        // 1. Check if we clicked a node
        for (let node of this._getVisibleNodesForUser()) {
            let dx = x - node.x;
            let dy = y - node.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < s2) {
                subject = { type: 'node', data: node };
                s2 = d2;
            }
        }



        return subject;
    }

    /**
     * While grouping is on, node positions are off limits.
     *
     * There is exactly one set of positions — the one in the database. Grouping only
     * borrows it for a look and gives it back on reset. If dragging were allowed, the
     * dragged node would carry its *cluster* position into the saved layout and the
     * original arrangement would be gone for good.
     *
     * Only node dragging is blocked; panning and zooming stay available.
     */
    _isNodeDragBlocked() {
        return this._effectiveGroupingMode() !== "none";
    }

    /** Your own grouping view, or the authority's while its stream shows one. */
    _effectiveGroupingMode() {
        if (this._groupingMode !== "none") return this._groupingMode;
        if (this._isTrueAuthority() || Date.now() - (this._streamSeenAt ?? 0) > 5000) return "none";
        return this._remoteGroupingMode ?? "none";
    }

    dragstarted(event) {
        this._dragVetoed = false;
        if (!this._canEditGraph(true)) return;
        if (event.subject.type === 'node' && this._isNodeDragBlocked()) {
            ui.notifications.info(this._localize("FANG.Messages.GroupingPositionsLocked", "Grouping view — positions are locked. Reset grouping to move characters."));
            return;
        }
        // An add-on may refuse the drag, for instance because someone else holds this node.
        if (event.subject.type === 'node' && Hooks.call("fang.nodeDragStart", this, event.subject.data) === false) {
            this._dragVetoed = true;
            return;
        }
        if (!event.active) this.simulation.alphaTarget(0.3).restart();
        this._isDragging = true;
        this._dragNodeId = event.subject.type === 'node' ? event.subject.data.id : null;
        if (event.subject.type === 'node') {
            event.subject.data.fx = event.subject.data.x;
            event.subject.data.fy = event.subject.data.y;
            // Immediate selection in sidebar when grabbing a node
        }
        this._hasDragged = false;

        // Hide tooltip immediately when dragging starts
        if (this._hoverTimeout) {
            clearTimeout(this._hoverTimeout);
            this._hoverTimeout = null;
        }
        this._tooltipVisibleForNode = null;
        const tooltip = this.element.querySelector("#fang-tooltip");
        if (tooltip) tooltip.classList.add("hidden");
    }

    /**
     * The node under the pointer, as the simulation holds it now. A rebuild during the
     * drag (a relay, a refresh) replaces the node objects; d3 still hands us the old one.
     */
    _liveDragNode(event) {
        const id = event.subject.data?.id;
        const live = id ? this.simulation?.nodes().find(n => n.id === id) : null;
        if (live && live !== event.subject.data) event.subject.data = live;
        return event.subject.data;
    }

    dragged(event) {
        if (this._dragVetoed) return;
        if (event.subject.type === 'node') {
            if (!this._canEditGraph(true)) return; // Silent during rapid drag events
            if (this._isNodeDragBlocked()) return; // Grouping view: positions are read-only
            const node = this._liveDragNode(event);
            // Invert coordinates to account for zoom/pan
            node.fx = this.transform.invertX(event.x);
            node.fy = this.transform.invertY(event.y);
            this._hasDragged = true;
            Hooks.callAll("fang.nodeDragged", this, node);
        }
    }

    dragended(event) {
        if (this._dragVetoed) { this._dragVetoed = false; return; }
        if (!this._canEditGraph(true)) return; // Silent at end
        // Grouping view: nothing was moved, so there is nothing to store. Saving here
        // would write cluster positions into the one real layout.
        if (event.subject.type === 'node' && this._isNodeDragBlocked()) return;
        if (!event.active) this.simulation.alphaTarget(0);
        if (event.subject.type === 'node') {
            this._liveDragNode(event);
            // Keep the node where it was dropped instead of releasing it back to the forces.
            // Placing someone is a statement — you put the family together on purpose — and
            // the physics cannot honour that: the relationship links pull a released node
            // straight back. Measured: dropped 300px away, it settled 214px off target.
            // Pinned it stays exactly put. "Position freigeben" in the right-click menu
            // hands it back to the simulation.
            if (event.subject.data.pinned || !this._isLayoutAuthority()) {
                event.subject.data.fx = event.subject.data.x;
                event.subject.data.fy = event.subject.data.y;
            } else {
                event.subject.data.fx = null;
                event.subject.data.fy = null;
            }
            // Remember that *we* placed this node. Only dragged nodes are allowed to
            // write their position during a merge — everything else the simulation
            // moved is drift, not intent, and must not overwrite other clients.
            if (event.subject.data.id && this._hasDragged) {
                (this._draggedNodeIds ??= new Set()).add(event.subject.data.id);
                // The authority stores the whole picture as it is at the drop, not only
                // the node that moved: everything it pushed aside has moved as well, and a
                // store that still holds their old places would pull followers back.
                if (this._isLayoutAuthority()) for (const n of this.simulation?.nodes() ?? []) this._draggedNodeIds.add(n.id);
                Hooks.callAll("fang.nodeDropped", this, event.subject.data);
            }
        }
        if (this._hasDragged) {
            this._lastDragTime = Date.now();
        }
        this._isDragging = false;
        this._dragNodeId = null;
        // Save position data after drag
        this.saveData();
        const deferred = this._refreshAfterDrag;
        this._refreshAfterDrag = null;
        deferred?.();
    }

    zoomed(event) {
        this.transform = event.transform;
        this.ticked();

        // Hide UI elements on pan/zoom
        const menu = this.element.querySelector("#fang-context-menu");
        if (menu) menu.classList.add("hidden");
        const tooltip = this.element.querySelector("#fang-tooltip");
        if (tooltip) tooltip.classList.add("hidden");

        if (this._hoverTimeout) {
            clearTimeout(this._hoverTimeout);
            this._hoverTimeout = null;
        }
        this._tooltipVisibleForNode = null;

        // Broadcast camera sync if active and we are GM
        if (this._isSyncCameraActive && game.user.isGM && !this._remoteSyncing) {
            game.socket.emit("module.fang", {
                action: "syncCamera",
                payload: {
                    x: event.transform.x,
                    y: event.transform.y,
                    k: event.transform.k
                }
            });
        }
    }

    /**
     * Re-centers the graph and adjusts zoom so all nodes are visible.
     * @param {boolean} transition - Whether to animate the transition.
     */
    // Re-centers the graph and adjusts zoom so all nodes are visible.
    // @param {boolean} transition - Whether to animate the transition.
    zoomToFit(transition = true) {
        const isMonitor = game.user.name.toLowerCase().includes("monitor");
        // Centering is a view-only operation â€” no edit lock required
        if (!this.canvas || !this.zoom || !this.graphData.nodes.length) return;

        const padding = 60;
        const width = isMonitor ? window.innerWidth : this.width;
        const height = isMonitor ? window.innerHeight : this.height;
        const sidebar = this.element ? this.element.querySelector(".sidebar") : null;
        const sidebarWidth = (sidebar && sidebar.style.display !== "none") ? sidebar.getBoundingClientRect().width : 0;
        const actualWidth = Math.max(100, width - sidebarWidth);

        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        this.graphData.nodes.forEach(d => {
            if (d.x < x0) x0 = d.x;
            if (d.y < y0) y0 = d.y;
            if (d.x > x1) x1 = d.x;
            if (d.y > y1) y1 = d.y;
        });

        // Add padding for token size + margin
        const nodeRadius = game.settings.get("fang", "tokenSize") || 40;
        const totalPadding = nodeRadius + padding;
        x0 -= totalPadding;
        y0 -= totalPadding;
        x1 += totalPadding;
        y1 += totalPadding;

        // Default: Center on the geometric middle of the bounding box
        let midX = (x0 + x1) / 2;
        let midY = (y0 + y1) / 2;

        // EXCLUSIVE: PIVOT ON BOSS NODES FOR MONITOR
        const centerNodes = this.graphData.nodes.filter(n => n.isCenter);
        if (isMonitor && centerNodes.length > 0) {
            midX = centerNodes.reduce((acc, n) => acc + n.x, 0) / centerNodes.length;
            midY = centerNodes.reduce((acc, n) => acc + n.y, 0) / centerNodes.length;
        }

        const dx = Math.max(x1 - x0, 100);
        const dy = Math.max(y1 - y0, 100);

        let scale;
        if (isMonitor && centerNodes.length > 0) {
            // Symmetrical scale for Monitor: 
            // Calculate distance to furthest edge from the BOSS mid-point
            const distRight = x1 - midX;
            const distLeft = midX - x0;
            const distBottom = y1 - midY;
            const distTop = midY - y0;
            const maxDX = Math.max(distRight, distLeft) * 2;
            const maxDY = Math.max(distBottom, distTop) * 2;
            scale = 0.9 / Math.max(maxDX / width, maxDY / height);
        } else {
            scale = 0.95 / Math.max(dx / width, dy / height);
        }

        // Constrain extreme zoom
        if (!isFinite(scale) || scale > 1.0) scale = 1.0;
        if (scale < 0.1) scale = 0.1;

        const transform = d3.zoomIdentity
            .translate(width / 2, height / 2)
            .scale(scale)
            .translate(-midX, -midY);

        if (transition) {
            d3.select(this.canvas).transition().duration(750).call(this.zoom.transform, transform);
        } else {
            d3.select(this.canvas).call(this.zoom.transform, transform);
        }
    }
    _handleCanvasMouseMove(event) {
        if (!this.transform) return;

        const bounds = this.canvas.getBoundingClientRect();
        const mouseX = event.clientX - bounds.left;
        const mouseY = event.clientY - bounds.top;

        // Legend first: it sits on top of the canvas in screen space, so a pointer over it
        // is over the legend, not over whatever node happens to be underneath.
        const legendFaction = this._factionAtLegendPoint(mouseX, mouseY);
        if (legendFaction !== this._hoveredFactionId) {
            this._hoveredFactionId = legendFaction;
            this.ticked();
        }
        if (legendFaction) {
            this.canvas.style.cursor = "pointer";
            return;
        }

        const x = this.transform.invertX(mouseX);
        const y = this.transform.invertY(mouseY);

        const radius = game.settings.get("fang", "tokenSize") || 33;
        const s2 = (radius * radius); // Node radius squared
        let hoveredNode = null;
        let minD2 = s2;

        for (let node of this._getVisibleNodesForUser()) {
            const dx = x - node.x;
            const dy = y - node.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < minD2) {
                hoveredNode = node;
                minD2 = d2;
            }
        }

        const tooltip = this.element.querySelector("#fang-tooltip");
        if (!tooltip) return;

        // _hoverLoreTooltipEnabled is initialised to false and never set to true anywhere —
        // hover lore was switched off long ago and reading lore moved to the context menu
        // (right-click → Info). The tooltip machinery below is therefore dormant, but it is
        // still the only place that can explain the pin marker, so the pin note is allowed
        // through while lore stays off.
        const nurPinHinweis = !this._hoverLoreTooltipEnabled;
        if (nurPinHinweis) {
            if (this._hoverTimeout) {
                clearTimeout(this._hoverTimeout);
                this._hoverTimeout = null;
            }
            // Track who we are over even when we have nothing to show. The logic below only
            // starts its timer when the hovered node *changes*, so leaving this stale means
            // moving from a node we skipped onto one we want to show reads as "no change"
            // and never fires.
            this._hoveredNodeId = hoveredNode ? hoveredNode.id : null;
            this._tooltipVisibleForNode = null;
            tooltip.classList.add("hidden");
            this.canvas.style.cursor = hoveredNode ? "pointer" : "grab";
            return;
        }

        // If the hovered node changed or we stopped hovering:
        if (this._hoveredNodeId !== (hoveredNode ? hoveredNode.id : null)) {
            // Clear existing timeout
            if (this._hoverTimeout) {
                clearTimeout(this._hoverTimeout);
                this._hoverTimeout = null;
            }
            this._hoveredNodeId = hoveredNode ? hoveredNode.id : null;
            this._tooltipVisibleForNode = null;

            // Hide tooltip immediately when moving off a node or onto a new one
            tooltip.classList.add("hidden");

            // Determine cursor: pointer for nodes, pointer for hoverable links, grab otherwise
            if (hoveredNode) {
                this.canvas.style.cursor = "pointer";
            } else {
                // Check if hovering over a link
                let overLink = false;
                const linkThreshold = 15 / (this.transform ? this.transform.k : 1);
                if (this._linkCounts) {
                    for (let idx = 0; idx < this.graphData.links.length; idx++) {
                        const link = this.graphData.links[idx];
                        if (!this._canUserSeeLink(link)) continue;
                        const s = link.source;
                        const t = link.target;
                        if (!s || !t || s.x === undefined || t.x === undefined) continue;

                        const pairInfo = this._linkCounts[link.pairKey];
                        const totalParams = pairInfo ? pairInfo.total : 1;
                        let dist;

                        if (totalParams === 1) {
                            dist = this._pointToSegmentDistance({ x, y }, s, t);
                        } else {
                            const linkIndex = pairInfo.links.indexOf(idx);
                            const offsetMultiplier = (totalParams % 2 === 0)
                                ? (linkIndex % 2 === 0 ? 1 : -1) * (Math.floor(linkIndex / 2) + 0.5)
                                : (linkIndex === 0 ? 0 : (linkIndex % 2 === 0 ? 1 : -1) * Math.floor((linkIndex + 1) / 2));
                            const ddx = t.x - s.x;
                            const ddy = t.y - s.y;
                            const ddist = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
                            const spreadDistance = 12 + (ddist * 0.05) + (totalParams * 4);
                            const finalOffset = offsetMultiplier * spreadDistance;
                            const isCanonical = this._getLinkEndpointId(link.source) < this._getLinkEndpointId(link.target);
                            const cDx = isCanonical ? ddx : -ddx;
                            const cDy = isCanonical ? ddy : -ddy;
                            const nx = -cDy / ddist;
                            const ny = cDx / ddist;
                            const midX = (s.x + t.x) / 2;
                            const midY = (s.y + t.y) / 2;
                            const ctrlX = midX + nx * finalOffset * 2;
                            const ctrlY = midY + ny * finalOffset * 2;

                            let minDistToCurve = Infinity;
                            let prevPx, prevPy;
                            for (let step = 0; step <= 15; step++) {
                                const tVal = step / 15;
                                const u = 1 - tVal;
                                const px = (u * u) * s.x + 2 * u * tVal * ctrlX + (tVal * tVal) * t.x;
                                const py = (u * u) * s.y + 2 * u * tVal * ctrlY + (tVal * tVal) * t.y;
                                if (step > 0) {
                                    const segDist = this._pointToSegmentDistance({ x, y }, { x: prevPx, y: prevPy }, { x: px, y: py });
                                    if (segDist < minDistToCurve) minDistToCurve = segDist;
                                }
                                prevPx = px;
                                prevPy = py;
                            }
                            dist = minDistToCurve;
                        }

                        if (dist < linkThreshold) {
                            overLink = true;
                            break;
                        }
                    }
                }
                this.canvas.style.cursor = overLink ? "pointer" : "grab";
            }

            // Start the timer if there is anything to say: lore, or — for the GM — the fact
            // that this character is pinned. Without the pin case a pinned character with no
            // lore would show the marker and never explain it.
            if (hoveredNode && (hoveredNode.lore || hoveredNode.playerLorePageId)) {
                // Protection: Don't show lore tooltip to players for hidden or
                // GM-only tokens. _canUserSeeNode already filters gmOnly nodes from
                // the render, but a stale hover reference could still slip through —
                // belt-and-suspenders.
                const canSeeLore = game.user.isGM || (!hoveredNode.hidden && !hoveredNode.gmOnly);
                if (!canSeeLore) return;

                this._hoverTimeout = setTimeout(async () => {
                    const currentNodeId = hoveredNode.id;
                    let tooltipHtml = "";

                    // Lore only when lore tooltips are actually on — otherwise this tooltip
                    // exists solely to explain the pin, and must not leak lore that the
                    // switch says to keep out of hover.
                    if (nurPinHinweis) {
                        // no lore
                    } else if (hoveredNode.playerLorePageId) {
                        try {
                            const entry = await this.getJournalEntry();
                            if (entry) {
                                const page = entry.pages.get(hoveredNode.playerLorePageId);
                                if (page && page.text && page.text.content) {
                                    tooltipHtml = page.text.content;
                                } else {
                                    tooltipHtml = "<em>(Empty Journal Page)</em>";
                                }
                            } else {
                                tooltipHtml = "<em>(Could not load Journal)</em>";
                            }
                        } catch (e) {
                            tooltipHtml = "<em>(Could not load Journal Page)</em>";
                        }
                    } else if (hoveredNode.lore) {
                        tooltipHtml = hoveredNode.lore.replace(/\n/g, '<br>');
                    }

                    if (this._hoveredNodeId !== currentNodeId) return;

                    this._tooltipVisibleForNode = currentNodeId;

                    // Show it immediately
                    tooltip.innerHTML = tooltipHtml;
                    const nodeScreenX = this.transform.applyX(hoveredNode.x);
                    const nodeScreenY = this.transform.applyY(hoveredNode.y);
                    const nodeRadiusScaled = (game.settings.get("fang", "tokenSize") || 33) * this.transform.k;
                    const cWidth = this.canvas.parentElement.clientWidth;

                    // Measure actual tooltip width by briefly rendering it off-screen
                    tooltip.style.left = '-9999px';
                    tooltip.style.top = '-9999px';
                    tooltip.classList.remove("hidden");
                    const actualTooltipWidth = tooltip.offsetWidth;

                    let tooltipX = nodeScreenX + nodeRadiusScaled + 15;
                    if (tooltipX + actualTooltipWidth > cWidth) {
                        tooltipX = nodeScreenX - nodeRadiusScaled - actualTooltipWidth - 15;
                    }

                    let tooltipY = nodeScreenY - 10;
                    tooltip.style.left = `${tooltipX}px`;
                    tooltip.style.top = `${tooltipY}px`;
                }, 450); // 450ms hover delay
            }
        } else if (hoveredNode && (hoveredNode.lore || hoveredNode.playerLorePageId) && this._tooltipVisibleForNode === hoveredNode.id) {
            // If the tooltip is actively visible for this node, keep it glued exactly to the node's potential bounds during mouse movement
            const nodeScreenX = this.transform.applyX(hoveredNode.x);
            const nodeScreenY = this.transform.applyY(hoveredNode.y);
            const nodeRadiusScaled = (game.settings.get("fang", "tokenSize") || 33) * this.transform.k;
            const cWidth = this.canvas.parentElement.clientWidth;
            const actualTooltipWidth = tooltip.offsetWidth;

            let tooltipX = nodeScreenX + nodeRadiusScaled + 15;
            if (tooltipX + actualTooltipWidth > cWidth) {
                tooltipX = nodeScreenX - nodeRadiusScaled - actualTooltipWidth - 15;
            }
            let tooltipY = nodeScreenY - 10;
            tooltip.style.left = `${tooltipX}px`;
            tooltip.style.top = `${tooltipY}px`;
        } else if (!hoveredNode) {
            // No node hovered and no change in hover state - still update cursor for link proximity
            let overLink = false;
            const linkThreshold = 15 / (this.transform ? this.transform.k : 1);
            if (this._linkCounts) {
                for (let idx = 0; idx < this.graphData.links.length; idx++) {
                    const link = this.graphData.links[idx];
                    if (!this._canUserSeeLink(link)) continue;
                    const s = link.source;
                    const t = link.target;
                    if (!s || !t || s.x === undefined || t.x === undefined) continue;

                    const pairInfo = this._linkCounts[link.pairKey];
                    const totalParams = pairInfo ? pairInfo.total : 1;
                    let dist;

                    if (totalParams === 1) {
                        dist = this._pointToSegmentDistance({ x, y }, s, t);
                    } else {
                        const linkIndex = pairInfo.links.indexOf(idx);
                        const offsetMultiplier = (totalParams % 2 === 0)
                            ? (linkIndex % 2 === 0 ? 1 : -1) * (Math.floor(linkIndex / 2) + 0.5)
                            : (linkIndex === 0 ? 0 : (linkIndex % 2 === 0 ? 1 : -1) * Math.floor((linkIndex + 1) / 2));
                        const ddx = t.x - s.x;
                        const ddy = t.y - s.y;
                        const ddist = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
                        const spreadDistance = 12 + (ddist * 0.05) + (totalParams * 4);
                        const finalOffset = offsetMultiplier * spreadDistance;
                        const isCanonical = this._getLinkEndpointId(link.source) < this._getLinkEndpointId(link.target);
                        const cDx = isCanonical ? ddx : -ddx;
                        const cDy = isCanonical ? ddy : -ddy;
                        const nx = -cDy / ddist;
                        const ny = cDx / ddist;
                        const midX = (s.x + t.x) / 2;
                        const midY = (s.y + t.y) / 2;
                        const ctrlX = midX + nx * finalOffset * 2;
                        const ctrlY = midY + ny * finalOffset * 2;

                        let minDistToCurve = Infinity;
                        let prevPx, prevPy;
                        for (let step = 0; step <= 15; step++) {
                            const tVal = step / 15;
                            const u = 1 - tVal;
                            const px = (u * u) * s.x + 2 * u * tVal * ctrlX + (tVal * tVal) * t.x;
                            const py = (u * u) * s.y + 2 * u * tVal * ctrlY + (tVal * tVal) * t.y;
                            if (step > 0) {
                                const segDist = this._pointToSegmentDistance({ x, y }, { x: prevPx, y: prevPy }, { x: px, y: py });
                                if (segDist < minDistToCurve) minDistToCurve = segDist;
                            }
                            prevPx = px;
                            prevPy = py;
                        }
                        dist = minDistToCurve;
                    }

                    if (dist < linkThreshold) {
                        overLink = true;
                        break;
                    }
                }
            }
            this.canvas.style.cursor = overLink ? "pointer" : "grab";
        }
    }

    // --- Export / Import ---

    /**
     * Export the current graph data as a JSON file.
     */
    _onExportGraph(event) {
        if (event) event.preventDefault();
        // The export holds everything, secrets included: the GM's alone, whoever calls it.
        if (!game.user.isGM) return;
        if (!this._canEditGraph(false, true)) return;

        // Prepare data (full state including factions and settings)
        const exportData = {
            nodes: this.graphData.nodes.map(n => ({
                id: n.id,
                actorId: n.actorId || null,
                isPlaceholder: !!n.isPlaceholder,
                placeholderType: n.placeholderType || null,
                img: n.img || null,
                name: n.name,
                originalName: n.originalName || n.name,
                isCenter: n.isCenter || false,
                lore: n.lore || "",
                playerLorePageId: n.playerLorePageId || null,
                journalUuid: n.journalUuid || null,
                questUuids: (n.questUuids || []).map(q => this._normalizeQuestRef(q)),
                hidden: n.hidden || false,
                gmOnly: n.gmOnly === true,
                secretKind: n.secretKind || "",
                displayName: n.displayName || "",
                playerNotes: n.playerNotes || "",
                showHiddenQuestsToPlayers: n.showHiddenQuestsToPlayers !== false,
                conditions: n.conditions || [],
                factionId: n.factionId || null,
                factionIds: this._getNodeFactionIds(n),
                zoneId: n.zoneId || null,
                role: n.role || "",
                x: n.x,
                y: n.y,
                vx: n.vx || 0,
                vy: n.vy || 0
            })),
            links: this.graphData.links
                .map(l => ({
                    source: typeof l.source === "object" ? l.source?.id : l.source,
                    target: typeof l.target === "object" ? l.target?.id : l.target,
                    label: l.label,
                    directional: !!l.directional,
                    gmOnly: l.gmOnly === true,
                    relationshipType: l.relationshipType || "",
                    questStatus: l.questStatus || ""
                }))
                .filter(l => l.source && l.target),
            factions: this.graphData.factions.map(f => ({
                id: f.id,
                name: f.name,
                icon: f.icon,
                color: f.color,
                description: f.description || "",
                playerVisible: f.playerVisible !== false,
                showInLegendForPlayers: f.showInLegendForPlayers !== false,
                showLinesForPlayers: f.showLinesForPlayers !== false,
                x: f.x,
                y: f.y,
                externalSource: f.externalSource ? foundry.utils.duplicate(f.externalSource) : null,
                externalMeta: f.externalMeta ? foundry.utils.duplicate(f.externalMeta) : null
            })),
            zones: (this.graphData.zones || []).map(z => this._normalizeZone(z)),
            relationshipTypes: (this.graphData.relationshipTypes || this._getDefaultRelationshipTypes()).map(t => this._normalizeRelationshipType(t)),
            showFactionLines: this.graphData.showFactionLines !== false,
            showFactionLegend: this.graphData.showFactionLegend !== false
        };

        const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const worldName = game.world.id;
        const filename = `fang - ${worldName} - ${timestamp}.json`;

        saveDataToFile(JSON.stringify(exportData, null, 2), "application/json", filename);
        ui.notifications.info(game.i18n.localize("FANG.Messages.ExportSuccess"));
    }

    /**
     * Import graph data from a JSON file.
     */
    async _onImportGraph(event) {
        if (!this._canEditGraph(false, true)) {
            event.target.value = "";
            return;
        }
        const file = event.target.files[0];
        if (!file) return;

        // Confirm overwrite with custom FANG dialog styling
        const confirm = await new Promise(resolve => {
            this._openDialog({
                title: game.i18n.localize("FANG.UI.Import"),
                content: `<p>${game.i18n.localize("FANG.Messages.ConfirmImport")}</p>`,
                buttons: {
                    yes: {
                        icon: '<i class="fas fa-check"></i>',
                        label: game.i18n.localize("Yes"),
                        callback: () => resolve(true)
                    },
                    no: {
                        icon: '<i class="fas fa-times"></i>',
                        label: game.i18n.localize("No"),
                        callback: () => resolve(false)
                    }
                },
                default: "no",
                close: () => resolve(false),
            classes: ["dialog", "fang-dialog"]
        });
        });

        if (!confirm) {
            event.target.value = ""; // Reset input
            return;
        }

        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const content = e.target.result;
                if (!content) throw new Error("File is empty");

                const importedData = JSON.parse(content);

                // Detailed structure log for debugging
                console.log("FANG | Debugging Import Data:", importedData);

                // Basic validation
                if (!importedData.nodes || !Array.isArray(importedData.nodes)) {
                    throw new Error("Missing or invalid 'nodes' array");
                }
                if (!importedData.links || !Array.isArray(importedData.links)) {
                    throw new Error("Missing or invalid 'links' array");
                }

                // Ensure all expected properties exist (provide defaults for older/manual exports)
                if (!importedData.factions || !Array.isArray(importedData.factions)) {
                    importedData.factions = [];
                }
                importedData.factions = importedData.factions.map(f => this._normalizeFaction(f));
                importedData.zones = Array.isArray(importedData.zones) ? importedData.zones.map(z => this._normalizeZone(z)) : [];
                importedData.relationshipTypes = Array.isArray(importedData.relationshipTypes) ? importedData.relationshipTypes.map(t => this._normalizeRelationshipType(t)) : this._getDefaultRelationshipTypes();
                if (importedData.showFactionLines === undefined) importedData.showFactionLines = true;
                if (importedData.showFactionLegend === undefined) importedData.showFactionLegend = true;
                importedData.nodes = importedData.nodes.map(node => ({
                    actorId: null,
                    isPlaceholder: false,
                    placeholderType: null,
                    img: null,
                    gmOnly: false,
                    secretKind: "",
                    zoneId: null,
                    ...node
                }));
                importedData.nodes.forEach(node => {
                    if (node.actorId === undefined || node.actorId === null) {
                        node.actorId = game.actors.get(node.id) ? node.id : null;
                    }
                    if (node.isPlaceholder === undefined) node.isPlaceholder = !node.actorId;
                    if (node.placeholderType === undefined) node.placeholderType = node.isPlaceholder ? "import" : null;
                });

                // Update internal state
                this.graphData = importedData;
                // The file's positions are the point of an import: count every node as
                // moved, or the merge keeps the stored layout. The centre moves with it.
                this._draggedNodeIds = new Set(importedData.nodes.map(n => n.id));
                this._layoutCenter = null;

                // Save to Journal
                await this.saveData();

                // Re-initialize and render
                this.initSimulation();
                this.render({ force: true });

                ui.notifications.info(game.i18n.localize("FANG.Messages.ImportSuccess"));
            } catch (err) {
                console.error("FANG | Import Error:", err);
                const errorMsg = `${game.i18n.localize("FANG.Messages.ImportError")}(${err.message})`;
                ui.notifications.error(errorMsg);
            } finally {
                event.target.value = ""; // Reset input
            }
        };
        reader.readAsText(file);
    }

    // --- Share / Remote Controls ---

    async _onShareGraph(event) {
        if (event) event.preventDefault();
        if (!this._canEditGraph(false, true)) return;
        game.socket.emit("module.fang", { action: "showGraph", payload: { journalName: "FANG Graph" } });
        ui.notifications.info(game.i18n.localize("FANG.Messages.GraphShown"));
    }

    async _onShareGraphMonitor(event) {
        if (event) event.preventDefault();
        if (!this._canEditGraph(false, true)) return;
        const monitorName = game.settings.get("fang", "monitorDisplayName").toLowerCase();
        game.socket.emit("module.fang", { action: "showGraphMonitor", payload: { journalName: "FANG Graph" } });
        ui.notifications.info(`${game.i18n.localize("FANG.Messages.GraphMonitorShown")}(${monitorName})`);
    }

    async _onCloseGraphRemote(event) {
        if (event) event.preventDefault();
        if (!this._canEditGraph(false, true)) return;
        game.socket.emit("module.fang", { action: "closeGraph" });
        ui.notifications.info(game.i18n.localize("FANG.Messages.GraphClosed"));
    }

    async _onCloseGraphMonitor(event) {
        if (event) event.preventDefault();
        if (!this._canEditGraph(false, true)) return;
        const monitorName = game.settings.get("fang", "monitorDisplayName").toLowerCase();
        game.socket.emit("module.fang", { action: "closeGraphMonitor" });
        ui.notifications.info(`${game.i18n.localize("FANG.Messages.MonitorViewClosed")}(${monitorName})`);
    }

    _onEdgeSpotlight(link) {
        const sourceNode = link.source;
        const targetNode = link.target;
        if (!sourceNode || !targetNode) return;

        if (!this._canUseGraphAction("spotlightLink", link)) {
            ui.notifications.warn(game.i18n.localize("FANG.Messages.SpotlightHiddenBlocked") || "Reveal the characters first before using Spotlight!");
            return;
        }

        const payload = this._buildEdgeSpotlightPayload(link);
        if (!payload) return;

        game.socket.emit("module.fang", {
            action: "spotlightEdgeStart",
            payload
        });

        this.startEdgeSpotlight(payload);
    }

    _buildEdgeSpotlightPayload(link) {
        if (!this._canUserSeeLink(link)) return null;
        const sourceNode = link.source;
        const targetNode = link.target;
        // The payload goes to every player: compose it from their perspective, never the GM one.
        const player = { isGM: false };
        const sourceImg = this._isNodeHiddenForUser(sourceNode, player)
            ? FANG_DEFAULT_PLACEHOLDER_IMG
            : this._getNodeImageSource(sourceNode) || sourceNode.imgElement?.src || "icons/svg/mystery-man.svg";
        const targetImg = this._isNodeHiddenForUser(targetNode, player)
            ? FANG_DEFAULT_PLACEHOLDER_IMG
            : this._getNodeImageSource(targetNode) || targetNode.imgElement?.src || "icons/svg/mystery-man.svg";

        return {
            linkId: link.index,
            label: link.label || "",
            info: link.info || "",
            sourcePortrait: sourceImg,
            targetPortrait: targetImg,
            sourceInset: this._isNodeHiddenForUser(sourceNode, player) ? "" : this.nodeImageInset(sourceNode, sourceImg),
            targetInset: this._isNodeHiddenForUser(targetNode, player) ? "" : this.nodeImageInset(targetNode, targetImg),
            sourceGround: this._isNodeHiddenForUser(sourceNode, player) ? "" : this._nodeBackgroundCss(sourceNode),
            targetGround: this._isNodeHiddenForUser(targetNode, player) ? "" : this._nodeBackgroundCss(targetNode),
            sourceX: sourceNode.x,
            sourceY: sourceNode.y,
            targetX: targetNode.x,
            targetY: targetNode.y,
            directional: link.directional || false
        };
    }

    startEdgeSpotlight(payload, options = {}) {
        if (!payload) return;
        const notify = options.notify !== false;
        if (this._spotlightTimeout) clearTimeout(this._spotlightTimeout);
        this._isSpotlightActive = true;
        this._playSpotlightSound();

        if (this.zoom) {
            // Center camera between the two nodes
            const midX = (payload.sourceX + payload.targetX) / 2;
            const midY = (payload.sourceY + payload.targetY) / 2;
            const dx = payload.targetX - payload.sourceX;
            const dy = payload.targetY - payload.sourceY;
            const dist = Math.sqrt(dx * dx + dy * dy);

            // Scale based on distance to fit both nodes roughly on screen. Cap at 1.5, floor at 0.5
            let targetScale = Math.min(1.5, Math.max(0.5, this.width / (dist * 1.5)));
            const tx = this.width / 2 - midX * targetScale;
            const ty = this.height / 2 - midY * targetScale;

            d3.select(this.canvas)
                .transition()
                .duration(1000)
                .call(this.zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(targetScale));
        }

        this._spotlightOverlayTimeout = setTimeout(() => {
            const overlay = this.element.querySelector("#fang-edge-spotlight-overlay");
            const title = this.element.querySelector("#edge-narrative-title");
            const textArea = this.element.querySelector("#edge-narrative-text");
            const sourcePortrait = this.element.querySelector("#edge-source-portrait");
            const targetPortrait = this.element.querySelector("#edge-target-portrait");

            if (overlay && title && textArea) {
                title.textContent = payload.label;
                textArea.innerHTML = payload.info || "";

                const cut = (el, inset, ground) => { if (!el) return; el.style.objectFit = inset ? "cover" : ""; el.style.objectViewBox = inset || ""; el.style.background = ground || ""; };
                if (payload.sourcePortrait && sourcePortrait) { sourcePortrait.src = payload.sourcePortrait; cut(sourcePortrait, payload.sourceInset, payload.sourceGround); }
                if (payload.targetPortrait && targetPortrait) { targetPortrait.src = payload.targetPortrait; cut(targetPortrait, payload.targetInset, payload.targetGround); }

                // Handle directional indicator
                const directionalIndicator = overlay.querySelector(".edge-directional-indicator");
                if (directionalIndicator) {
                    directionalIndicator.style.display = payload.directional ? "flex" : "none";
                }

                overlay.classList.remove("hidden");
                // Wie bei einer Figur: nur in der eigenen Infokarte, ein Spotlight räumt sie weg.
                this._renderPersonalNotes(overlay, options.personalLink ?? null, "link").catch(err => console.error("FANG | personal notes", err));
            }
        }, 1000);

        if (notify) ui.notifications.info(game.i18n.localize("FANG.Messages.SpotlightStarted").replace("{actor}", payload.label));
    }

    async _buildNodeSpotlightPayload(node, { forceAsPlayer = false } = {}) {
        if (!this._canUserSeeNode(node)) return null;
        // Spotlight payload travels via socket to every connected player. When the GM
        // broadcasts a spotlight, pass forceAsPlayer:true so the payload is composed
        // from the player perspective — same fields, same hidden/alias handling. The
        // GM then sees the player-safe overlay too (consistent across the table).
        // Private GM context belongs in the lore editor, not the spotlight.
        const hiddenForUser = forceAsPlayer ? !!(node.hidden) : this._isNodeHiddenForUser(node);
        const escapeHtml = foundry.utils.escapeHTML ?? ((value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        }[char])));
        const formatPlayerNotes = (notes) => String(notes || "")
            .trim()
            .split(/\n{2,}/)
            .map(paragraph => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
            .join("");

        const imgSrc = hiddenForUser ? FANG_DEFAULT_PLACEHOLDER_IMG : this._getNodeImageSource(node);
        const role = hiddenForUser ? "" : node.role || "";
        // All of them, primary first. The subtitle is where someone looks to find out who a
        // character answers to, and naming only one of three would be the wrong answer.
        const faction = hiddenForUser ? "" : this._getNodeFactionIds(node)
            .map(id => this.graphData.factions.find(f => f.id === id))
            .filter(f => f && f.playerVisible !== false)
            .map(f => f.name)
            .filter(Boolean)
            .join(", ");
        const subtitle = [role, faction].filter(s => s).join(" - ");

        let loreText = hiddenForUser ? formatPlayerNotes(node.playerNotes) : node.lore || "";
        if (node.playerLorePageId) {
            try {
                const entry = await this.getJournalEntry();
                if (entry) {
                    const page = entry.pages.get(node.playerLorePageId);
                    if (page && page.text && page.text.content) {
                        loreText = hiddenForUser && node.playerNotes
                            ? `${page.text.content}<hr>${formatPlayerNotes(node.playerNotes)}`
                            : page.text.content;
                    }
                }
            } catch (e) {
                console.error("FANG | Error loading Spotlight Journal Page", e);
            }
        }

        // Name and quests from the same perspective as everything else in the payload. The
        // GM composing a spotlight on a hidden node must not ship its real name or its
        // GM-only quests to every player.
        const unknown = game.i18n.localize("FANG.Dropdowns.Unknown");
        const asPlayer = forceAsPlayer ? { isGM: false } : game.user;
        return {
            nodeId: node.id,
            name: hiddenForUser ? (node.displayName || unknown) : (node.name || unknown),
            subtitle: subtitle,
            lore: loreText,
            portrait: imgSrc,
            portraitInset: hiddenForUser ? "" : this.nodeImageInset(node, imgSrc),
            portraitGround: hiddenForUser ? "" : this._nodeBackgroundCss(node),
            quests: this._getNodeQuestsForUser(node, asPlayer)
        };
    }

    async _openLocalNodeInfo(node) {
        if (!node || !this._canUseGraphAction("viewNode", node)) return;
        const payload = await this._buildNodeSpotlightPayload(node);
        // Nur die eigene Infokarte trägt die persönliche Notiz, nie ein Spotlight für alle.
        this.startSpotlight(payload, { broadcastQuests: false, notify: false, personalNode: node });
    }

    async _onSpotlight(node) {
        if (!node || !this._canUseGraphAction("spotlightNode", node)) return;
        // Spotlight can be used by anyone who can right-click (no lock required).
        // Always build the payload from the player perspective — see comment on
        // _buildNodeSpotlightPayload. This prevents any GM-only fields (e.g. private
        // notes in node.lore) from being shipped to players via the socket.
        const payload = await this._buildNodeSpotlightPayload(node, { forceAsPlayer: true });
        if (!payload) return;

        game.socket.emit("module.fang", {
            action: "spotlightStart",
            payload
        });

        this.startSpotlight(payload);
    }

    /**
     * Play the configured spotlight sting.
     *
     * Local playback only: every spotlight is already broadcast to all clients, so each
     * one calls this for itself. Routing the audio through Foundry's socket as well
     * would play it twice for everyone.
     * Silent by default (no sound configured) and never fatal — a missing file must not
     * take the spotlight down with it.
     */
    _playSpotlightSound() {
        try {
            const src = game.settings.get("fang", "spotlightSound");
            if (!src) return;
            const volume = Number(game.settings.get("fang", "spotlightSoundVolume") ?? 0.6);
            if (!(volume > 0)) return;
            foundry.audio.AudioHelper.play({ src, volume, autoplay: true, loop: false }, false);
        } catch (err) {
            console.warn("FANG | Could not play spotlight sound.", err);
        }
    }

    startSpotlight(payload, options = {}) {
        if (!payload) return;
        const broadcastQuests = options.broadcastQuests !== false;
        const notify = options.notify !== false;

        if (this._spotlightTimeout) clearTimeout(this._spotlightTimeout);
        this._isSpotlightActive = true;
        this._playSpotlightSound();

        // 1. Find the node position
        const node = this.graphData.nodes.find(n => n.id === payload.nodeId);
        if (node && this.zoom) {
            // 2. Animate camera zoom to node
            const targetScale = 1.5;
            const tx = this.width / 2 - node.x * targetScale;
            const ty = this.height / 2 - node.y * targetScale;

            d3.select(this.canvas)
                .transition()
                .duration(1000)
                .call(this.zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(targetScale));
        }

        // 3. Populate and show narrative overlay (Delayed for 1s to allow zoom to settle)
        this._spotlightOverlayTimeout = setTimeout(() => {
            const overlay = this.element.querySelector("#fang-narrative-overlay");
            const title = this.element.querySelector("#narrative-title");
            const subtitle = this.element.querySelector("#narrative-subtitle");
            const textArea = this.element.querySelector("#narrative-text");
            const portrait = this.element.querySelector("#narrative-portrait");
            const portraitContainer = this.element.querySelector(".narrative-portrait-container");
            const questsContainer = this.element.querySelector("#narrative-quests-container");
            const questsList = this.element.querySelector("#narrative-quests-list");

            if (overlay && title && textArea) {
                title.textContent = payload.name;
                if (subtitle) subtitle.textContent = payload.subtitle || "";
                textArea.innerHTML = payload.lore || "...";

                if (payload.portrait && portrait) {
                    portrait.src = payload.portrait;
                    portrait.style.objectFit = payload.portraitInset ? "cover" : "";
                    portrait.style.objectViewBox = payload.portraitInset || "";
                    portrait.style.background = payload.portraitGround || "";
                    portraitContainer.classList.remove("hidden");
                } else {
                    portraitContainer.classList.add("hidden");
                }

                // Handle Quests
                if (payload.quests && payload.quests.length > 0) {
                    questsList.innerHTML = payload.quests.map(q => `
                        <li class="narrative-quest-item" data-uuid="${q.uuid}">
                            <i class="fas fa-scroll"></i>
                            <span>${q.name}</span>
                        </li>
                    `).join("");

                    // Add click listeners to quest items (Short Click vs Long Press)
                    questsList.querySelectorAll(".narrative-quest-item").forEach(item => {
                        let clickTimer = null;
                        const uuid = item.dataset.uuid;

                        item.addEventListener("mousedown", (e) => {
                            if (e.button !== 0) return;
                            clickTimer = setTimeout(async () => {
                                clickTimer = null;
                                // Long Press: Open Journal Sheet
                                const opened = await this._openJournalDocument(uuid);
                                if (!opened) ui.notifications.warn(game.i18n.localize("FANG.Notify.QuestJournalMissing"));
                            }, 500);
                        });

                        item.addEventListener("mouseup", (e) => {
                            if (e.button !== 0) return;
                            if (clickTimer) {
                                clearTimeout(clickTimer);
                                clickTimer = null;
                                // Short Click: keep quests local when the parent node info was opened locally.
                                this._onQuestSpotlight(uuid, { broadcast: broadcastQuests });
                            }
                        });

                        item.addEventListener("mouseleave", () => {
                            if (clickTimer) {
                                clearTimeout(clickTimer);
                                clickTimer = null;
                            }
                        });
                    });

                    questsContainer.classList.remove("hidden");
                } else {
                    questsContainer.classList.add("hidden");
                }

                overlay.classList.remove("hidden");
                // Die persönliche Notiz nur in der eigenen Infokarte; ein Spotlight für alle räumt sie weg.
                this._renderPersonalNotes(overlay, options.personalNode ?? null).catch(err => console.error("FANG | personal notes", err));
            }
        }, 1000);

        if (notify) ui.notifications.info(game.i18n.localize("FANG.Messages.SpotlightStarted").replace("{actor}", payload.name));
    }

    // --- Persönliche Notizen -----------------------------------------------------------------
    //
    // Jeder schreibt sich an eine Figur eine eigene Notiz, etwa eine Vermutung zu einem NSC
    // (Ninjo, 22.11.2026), und seit dem 24.11.2026 genauso an eine Verbindung: Deren
    // Beschreibung gilt für alle, die eigene Notiz daran nur für den Verfasser. `kind` ist
    // "node" oder "link"; jede Art hat ihr eigenes Flag, damit die Notizen an Figuren bleiben,
    // wo sie waren. Sie liegt als Flag am eigenen Benutzer: Den darf jeder Spieler selbst
    // beschreiben, auch ohne Spielleitung online. FANG zeigt sie nur dem Verfasser, der
    // Spielleitung nur, wenn die Welt es erlaubt. Das ist eine Grenze der Oberfläche, keine der
    // Daten: Foundry liefert jedem Client alle Benutzer samt Flags aus (geprüft mit 14.370), wer
    // die Konsole bedient, liest sie. Ein Ort, den andere Clients nicht bekommen, gibt es in
    // Foundry nicht, auch kein Journal mit Besitz nur für den Autor.

    _personalNoteFlag(kind = "node") {
        return kind === "link" ? "personalLinkNotes" : "personalNotes";
    }

    /** Die eigene Notiz zu einer Figur (oder Verbindung), als bereinigtes HTML, oder "". */
    _getPersonalNote(id, user = game.user, kind = "node") {
        const raw = user?.getFlag?.("fang", this._personalNoteFlag(kind))?.[id]?.html;
        return typeof raw === "string" ? raw : "";
    }

    /**
     * Speichert die Notiz eines Nutzers; eine leere löscht sie. Bereinigt, damit nie Skript
     * darin steht. Ohne `user` die eigene. Für einen anderen Nutzer nur über
     * `api.view.asUser`, das vorher prüft, ob die Figur in dessen Sicht liegt; Foundry lässt
     * eine Spielleitung, auch eine Assistenz, andere Nutzer ändern.
     * Der Hook kommt auch beim Löschen, mit `deleted: true`: Wer eine Liste der Notizen zeigt,
     * muss eine gelöschte genauso verschwinden lassen, wie er eine neue zeigt.
     */
    async _savePersonalNote(id, html, user = game.user, kind = "node") {
        if (!id || !user) return false;
        const flag = this._personalNoteFlag(kind);
        // Der Hook nennt die Figur wie bisher als nodeId, eine Verbindung als linkId.
        const about = kind === "link" ? { kind: "link", linkId: id } : { kind: "node", nodeId: id };
        const clean = foundry.utils.cleanHTML(String(html ?? "")).trim();
        if (fangView.isEmptyNote(clean)) {
            if (this._getPersonalNote(id, user, kind)) {
                await user.unsetFlag("fang", `${flag}.${id}`);
                Hooks.callAll("fang.personalNoteSaved", this, { ...about, user, deleted: true });
            }
            return true;
        }
        await user.setFlag("fang", `${flag}.${id}`, { html: clean, updated: Date.now() });
        Hooks.callAll("fang.personalNoteSaved", this, { ...about, user, deleted: false });
        return true;
    }

    /** Wie eine Verbindung im Titel des Editors heißt: ihre beiden Enden, wie der Nutzer sie kennt. */
    _personalNoteSubjectName(subject, kind = "node") {
        if (kind !== "link") return this._getSafeNodeName(subject);
        const ends = [subject.source, subject.target].map(end => this._getSafeNodeName(this._resolveNodeReference(end))).join(" / ");
        return subject.label ? `${subject.label} (${ends})` : ends;
    }

    _personalNotesHidden() {
        // Nie auf einem Bildschirm, den jemand anders steuert, und nie am Monitor des Tisches.
        const monitorName = String(game.settings.get("fang", "monitorDisplayName") || "").trim().toLowerCase();
        return !!this._openedRemotely || !!(monitorName && game.user.name.toLowerCase().includes(monitorName));
    }

    async _renderPersonalNotes(overlay, node, kind = "node") {
        const content = overlay?.querySelector(".narrative-content");
        content?.querySelector(".fang-personal-notes")?.remove();
        if (!node?.id || !content || this._personalNotesHidden()) return;
        const t = (key, fallback) => this._localize(`FANG.PersonalNotes.${key}`, fallback);
        const esc = (value) => this._escapeHtml(String(value ?? ""));
        const TextEditor = foundry.applications.ux.TextEditor.implementation;
        const enrich = (html) => TextEditor.enrichHTML(foundry.utils.cleanHTML(html), { secrets: false });
        const mine = this._getPersonalNote(node.id, game.user, kind);
        let others = "";
        if (game.user.isGM && game.settings.get("fang", "personalNotesGM")) {
            const rows = [];
            for (const user of game.users) {
                if (user.id === game.user.id) continue;
                const note = this._getPersonalNote(node.id, user, kind);
                if (note) rows.push(`<li><strong>${this._personHtml(user)}</strong><div class="fang-personal-note">${await enrich(note)}</div></li>`);
            }
            if (rows.length) others = `<h5>${esc(t("Others", "Notes of the players"))}</h5><ul class="fang-personal-others">${rows.join("")}</ul>`;
        }
        const section = document.createElement("section");
        section.className = "fang-personal-notes";
        section.setAttribute("aria-label", t("Title", "My note"));
        section.innerHTML = `
            <h4><i class="fas fa-feather-pointed" aria-hidden="true"></i> ${esc(t("Title", "My note"))}</h4>
            ${mine ? `<div class="fang-personal-note">${await enrich(mine)}</div>` : `<p class="fang-personal-empty">${esc(kind === "link" ? t("EmptyLink", "No note yet.") : t("Empty", "No note yet."))}</p>`}
            <div class="fang-personal-actions">
                <button type="button" class="fang-canvas-prompt-action fang-personal-edit"><i class="fas fa-pen" aria-hidden="true"></i> <span>${esc(mine ? t("Edit", "Edit note") : t("Write", "Write a note"))}</span></button>
            </div>
            <p class="fang-personal-hint">${esc(t(game.settings.get("fang", "personalNotesGM") ? "HintWithGm" : "Hint", "Only you see this note in FANG."))}</p>
            ${others}`;
        content.appendChild(section);
        section.querySelector(".fang-personal-edit").addEventListener("click", () => this._editPersonalNote(node, overlay, kind));
    }

    /** Die eigene Notiz im Editor von Foundry bearbeiten: Absätze, Listen, Verweise. */
    async _editPersonalNote(node, overlay = null, kind = "node") {
        if (!node?.id) return false;
        const t = (key, fallback) => this._localize(`FANG.PersonalNotes.${key}`, fallback);
        const esc = (value) => this._escapeHtml(String(value ?? ""));
        const PM = foundry.applications.elements.HTMLProseMirrorElement;
        const current = this._getPersonalNote(node.id, game.user, kind);
        const name = this._personalNoteSubjectName(node, kind);
        const result = await foundry.applications.api.DialogV2.wait({
            window: { title: t("EditorTitle", "My note on {name}").replace("{name}", name), icon: "fas fa-feather-pointed" },
            classes: ["fang-dialog", "fang-personal-editor-dialog"],
            position: { width: 680 },
            content: `<p class="hint">${esc(t(game.settings.get("fang", "personalNotesGM") ? "HintWithGm" : "Hint", "Only you see this note in FANG."))}</p><div class="fang-personal-editor-host"></div>`,
            render: (event, dialog) => {
                const host = dialog.element.querySelector(".fang-personal-editor-host");
                if (!host || host.querySelector("prose-mirror")) return;
                const editor = PM.create({ name: "personalNote", value: current, toggled: false, collaborate: false, height: 280 });
                editor.setAttribute("aria-label", t("Title", "My note"));
                host.appendChild(editor);
            },
            buttons: [
                { action: "keepNote", label: t("Save", "Save note"), icon: "fas fa-save", default: true,
                    callback: (event, button) => {
                        const form = button.form ?? button.closest("form");
                        const editor = form?.querySelector("prose-mirror");
                        // Als Objekt, nicht als Text: DialogV2 gibt bei einem Knopf ohne
                        // Rückgabe dessen action zurück, also "cancel". Als Text geprüft wurde
                        // daraus am 12.12.2026 eine Notiz mit dem Inhalt "cancel".
                        return typeof editor?.value === "string" ? { html: editor.value } : null;
                    } },
                { action: "cancel", label: this._localize("FANG.Dialogs.BtnCancel", "Cancel") }
            ],
            rejectClose: false
        });
        if (typeof result?.html !== "string") return false;
        await this._savePersonalNote(node.id, result.html, game.user, kind);
        if (overlay && !overlay.classList.contains("hidden")) await this._renderPersonalNotes(overlay, node, kind);
        return true;
    }

    stopSpotlight() {
        if (this._spotlightTimeout) clearTimeout(this._spotlightTimeout);
        if (this._spotlightOverlayTimeout) clearTimeout(this._spotlightOverlayTimeout);
        this._isSpotlightActive = false;
        this._stopMonitorAutoScroll();
        this._detachQuestSpotlightScrollSync();

        // Hide overlays
        const overlay = this.element.querySelector("#fang-narrative-overlay");
        const edgeOverlay = this.element.querySelector("#fang-edge-spotlight-overlay");
        const questOverlay = this.element.querySelector("#fang-quest-spotlight-overlay");
        if (overlay) overlay.classList.add("hidden");
        if (edgeOverlay) edgeOverlay.classList.add("hidden");
        if (questOverlay) questOverlay.classList.add("hidden");

        // Return to normal view
        this.zoomToFit(true);

        // If we are GM, tell everyone to stop too
        if (game.user.isGM) {
            game.socket.emit("module.fang", { action: "spotlightStop" });
            game.socket.emit("module.fang", { action: "questSpotlightStop" });
        }
    }

    async _getQuestSpotlightPayload(questUuid, { broadcast = false } = {}) {
        const doc = await this._resolveJournalDocument(questUuid);
        if (!doc) return null;

        const title = this._getJournalDocumentTitle(doc);
        // Only a page the reader may open, and for everyone at once only one every player may
        // open. Secret sections stay out either way: the spotlight is shown at the table.
        const OBSERVER = CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER;
        const openToPlayers = (page) => {
            const own = page.ownership?.default ?? -1;
            const effective = own === -1 ? (page.parent?.ownership?.default ?? 0) : own;
            return effective >= OBSERVER;
        };
        const isOpen = (page) => (broadcast || !game.user.isGM)
            ? page.testUserPermission(game.user, "OBSERVER") && (!broadcast || openToPlayers(page))
            : true;
        let content = this._getJournalDocumentTextContent(doc, isOpen);
        if (content) {
            const editor = foundry.applications?.ux?.TextEditor?.implementation ?? globalThis.TextEditor;
            content = await editor.enrichHTML(content, { secrets: false, documents: true, links: true, rolls: false });
        }

        if (!content) content = "...";

        return {
            uuid: questUuid,
            name: title,
            content: content
        };
    }

    async _onQuestSpotlight(questUuid, { broadcast = true } = {}) {
        try {
            const payload = await this._getQuestSpotlightPayload(questUuid, { broadcast });
            if (!payload) return;

            if (broadcast) {
                game.socket.emit("module.fang", {
                    action: "questSpotlightStart",
                    payload: payload
                });
            }

            // Start locally
            this.startQuestSpotlight(payload);

        } catch (e) {
            console.error("FANG | Error in Quest Spotlight", e);
        }
    }

    startQuestSpotlight(payload) {
        const overlay = this.element.querySelector("#fang-quest-spotlight-overlay");
        const title = this.element.querySelector("#quest-spotlight-title");
        const textArea = this.element.querySelector("#quest-spotlight-text");

        if (overlay && title && textArea) {
            this._playSpotlightSound();
            this._stopMonitorAutoScroll();
            this._detachQuestSpotlightScrollSync();
            title.textContent = payload.name;
            textArea.innerHTML = payload.content;

            // Hide other overlays just in case
            const mainOverlay = this.element.querySelector("#fang-narrative-overlay");
            if (mainOverlay) mainOverlay.classList.add("hidden");

            overlay.classList.remove("hidden");

            // Close listener
            overlay.querySelector(".narrative-close").onclick = () => {
                this.stopQuestSpotlight();
            };

            // Monitor mode: auto-scroll long quest text since nobody can interact with the display.
            // We scroll the card container (it already has overflow-y: auto).
            const card = overlay.querySelector(".quest-spotlight-card");
            this._startMonitorAutoScroll(card);

            // GM: broadcast scroll position so in-person monitor(s) can follow without interaction.
            this._attachQuestSpotlightScrollSync(card);
        }
    }

    stopQuestSpotlight() {
        this._stopMonitorAutoScroll();
        this._detachQuestSpotlightScrollSync();
        const overlay = this.element.querySelector("#fang-quest-spotlight-overlay");
        if (overlay) overlay.classList.add("hidden");

        // Re-show main narrative spotlight if it was active
        if (this._isSpotlightActive) {
            const mainOverlay = this.element.querySelector("#fang-narrative-overlay");
            if (mainOverlay) mainOverlay.classList.remove("hidden");
        }

        if (game.user.isGM) {
            game.socket.emit("module.fang", { action: "questSpotlightStop" });
        }
    }

    _attachQuestSpotlightScrollSync(scrollEl) {
        if (!game.user.isGM) return;
        if (this._isMonitorClient()) return;
        if (!scrollEl) return;

        this._questSpotlightScrollEl = scrollEl;
        this._questSpotlightScrollHandler = () => {
            if (this._questSpotlightScrollRaf) return;
            this._questSpotlightScrollRaf = requestAnimationFrame(() => {
                this._questSpotlightScrollRaf = null;
                if (!this._questSpotlightScrollEl?.isConnected) return;

                game.socket.emit("module.fang", {
                    action: "questSpotlightScroll",
                    payload: {
                        scrollTop: this._questSpotlightScrollEl.scrollTop
                    }
                });
            });
        };

        scrollEl.addEventListener("scroll", this._questSpotlightScrollHandler, { passive: true });

        // Send initial position (top) after layout so monitors start correctly.
        setTimeout(() => {
            if (!this._questSpotlightScrollEl?.isConnected) return;
            game.socket.emit("module.fang", { action: "questSpotlightScroll", payload: { scrollTop: 0 } });
        }, 50);
    }

    _detachQuestSpotlightScrollSync() {
        if (this._questSpotlightScrollEl && this._questSpotlightScrollHandler) {
            this._questSpotlightScrollEl.removeEventListener("scroll", this._questSpotlightScrollHandler);
        }
        if (this._questSpotlightScrollRaf) cancelAnimationFrame(this._questSpotlightScrollRaf);
        this._questSpotlightScrollEl = null;
        this._questSpotlightScrollHandler = null;
        this._questSpotlightScrollRaf = null;
        this._remoteQuestSpotlightScrolling = false;
    }

    syncQuestSpotlightScroll(payload) {
        if (!this._isMonitorClient()) return;
        const overlay = this.element.querySelector("#fang-quest-spotlight-overlay");
        if (!overlay || overlay.classList.contains("hidden")) return;
        const card = overlay.querySelector(".quest-spotlight-card");
        if (!card) return;

        // If GM is driving the scroll, do not also auto-scroll locally.
        this._stopMonitorAutoScroll();

        this._remoteQuestSpotlightScrolling = true;
        card.scrollTop = Math.max(0, Number(payload?.scrollTop ?? 0));
        this._remoteQuestSpotlightScrolling = false;
    }

    _isMonitorClient() {
        // The app sets this class for the configured monitor display name.
        return document?.body?.classList?.contains("fang-monitor");
    }

    _startMonitorAutoScroll(scrollEl) {
        this._stopMonitorAutoScroll();
        if (!this._isMonitorClient()) return;
        if (!scrollEl) return;

        // Wait for layout so scrollHeight is correct after innerHTML changes.
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                const maxScroll = scrollEl.scrollHeight - scrollEl.clientHeight;
                if (!(maxScroll > 8)) return; // no overflow, nothing to do

                const pxPerSecond = 14; // slow, readable pace on big screens
                const pauseMs = 1800;
                let lastTs = null;

                const step = (ts) => {
                    if (!this._isMonitorClient()) return; // safety if mode changes
                    if (!scrollEl.isConnected) return;

                    const currentMax = scrollEl.scrollHeight - scrollEl.clientHeight;
                    if (!(currentMax > 8)) return;

                    if (lastTs == null) lastTs = ts;
                    const dt = (ts - lastTs) / 1000;
                    lastTs = ts;

                    scrollEl.scrollTop = Math.min(currentMax, scrollEl.scrollTop + pxPerSecond * dt);

                    if (scrollEl.scrollTop >= currentMax - 1) {
                        this._monitorAutoScrollTimer = setTimeout(() => {
                            if (!scrollEl.isConnected) return;
                            scrollEl.scrollTop = 0;
                            lastTs = null;
                            this._monitorAutoScrollRaf = requestAnimationFrame(step);
                        }, pauseMs);
                        return;
                    }

                    this._monitorAutoScrollRaf = requestAnimationFrame(step);
                };

                this._monitorAutoScrollTimer = setTimeout(() => {
                    this._monitorAutoScrollRaf = requestAnimationFrame(step);
                }, pauseMs);
            });
        });
    }

    _stopMonitorAutoScroll() {
        if (this._monitorAutoScrollRaf) cancelAnimationFrame(this._monitorAutoScrollRaf);
        if (this._monitorAutoScrollTimer) clearTimeout(this._monitorAutoScrollTimer);
        this._monitorAutoScrollRaf = null;
        this._monitorAutoScrollTimer = null;
    }

    remoteSyncCamera(payload) {
        if (!this.zoom || !this.canvas || this._remoteSyncing) return;

        // Set syncing flag to prevent feedback loops if we are also a GM (unlikely but safe)
        this._remoteSyncing = true;

        const transform = d3.zoomIdentity.translate(payload.x, payload.y).scale(payload.k);

        // Apply transform immediately without transition for smooth following
        d3.select(this.canvas)
            .call(this.zoom.transform, transform);

        this._remoteSyncing = false;
    }

    _onClose(options) {
        super._onClose(options);
        if (this._spotlightTimeout) clearTimeout(this._spotlightTimeout);
        if (this._spotlightOverlayTimeout) clearTimeout(this._spotlightOverlayTimeout);
        if (this._animationFrameId) cancelAnimationFrame(this._animationFrameId);
        if (this.simulation) this.simulation.stop();
        this._animationFrameId = null;
        this._initialZoomApplied = false;
        this.transform = null;

        this._activeView = "graph";
        this._guideOffered = false;
        Hooks.callAll("fang.appClosed", this);

        // Release edit lock if I am the holder
        this._releaseMyLock();
    }

    /**
     * The views at the top of the rail: the character graph, plus whatever an add-on
     * registered. They switch what the canvas area shows, and the current one stays marked,
     * so the rail always says where you are.
     */
    _renderViewRailButtons() {
        const host = this.element?.querySelector("#fangRailViews");
        if (!host) return;
        host.innerHTML = "";
        const own = { id: "graph", icon: "fa-people-group", label: this._localize("FANG.UI.ViewGraph", "Character graph") };
        const views = [own, ...(game.modules.get("fang")?.api?.extension?._views ?? []).filter(v => !v.gmOnly || game.user.isGM)];
        if (!views.some(v => v.id === this._activeView)) this._activeView = "graph";
        for (const def of views) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "fang-rail-btn fang-rail-view";
            btn.id = `fangRailView-${def.id}`;
            const label = typeof def.label === "function" ? def.label() : def.label;
            btn.title = label; btn.dataset.tooltip = label; btn.setAttribute("aria-label", label);
            btn.innerHTML = `<i class="fas ${this._escapeHtml(def.icon || "fa-puzzle-piece")}" aria-hidden="true"></i>`;
            btn.addEventListener("click", (event) => { event.preventDefault(); this.showView(def.id); });
            host.appendChild(btn);
        }
        // No add-on view: the place where one would be says what the add-on brings, muted,
        // and only to the GM, who is the one to decide about it.
        if (views.length === 1 && game.user.isGM) {
            const t = (key, fallback) => this._localize(`FANG.Guide.${key}`, fallback);
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "fang-rail-btn fang-rail-view is-teaser";
            const label = t("PremiumButton", "Places (FANG Premium)");
            btn.title = label; btn.dataset.tooltip = label; btn.setAttribute("aria-label", label);
            btn.innerHTML = `<i class="fas fa-map-location-dot" aria-hidden="true"></i>`;
            btn.addEventListener("click", (event) => {
                event.preventDefault();
                this._closeSidebarPanel();
                this.showGuide({
                    id: "premium-teaser",
                    icon: "fa-gem",
                    title: t("PremiumTitle", "FANG Premium"),
                    intro: t("PremiumIntro", "An add-on module for this graph. FANG itself stays free and complete; Premium adds views and tools on top."),
                    points: [
                        { icon: "fa-map-location-dot", title: t("PremiumPlacesTitle", "Places"), text: t("PremiumPlacesText", "Who was where, and when: a timeline of places, read out of the chronicle, with rooms, hidden places and journeys for every character.") },
                        { icon: "fa-gem", title: t("PremiumItemsTitle", "Items"), text: t("PremiumItemsText", "Drag items into the graph and connect them to whoever owns, seeks or made them.") },
                        { icon: "fa-people-arrows", title: t("PremiumCollabTitle", "Editing together"), text: t("PremiumCollabText", "GM and players edit the graph at the same time and see each other doing it.") }
                    ]
                }, { force: true });
            });
            host.appendChild(btn);
        }
        this._markActiveView();
    }

    _markActiveView() {
        const container = this.element?.querySelector(".fang-app-container") || this.element;
        container?.setAttribute("data-active-view", this._activeView || "graph");
        this.element?.querySelectorAll(".fang-rail-view").forEach(btn => {
            const current = btn.id === `fangRailView-${this._activeView || "graph"}`;
            btn.classList.toggle("is-current", current);
            if (current) btn.setAttribute("aria-current", "page"); else btn.removeAttribute("aria-current");
        });
    }

    // --- Guides: what a view is for and what is not obvious in it ---

    /** The character graph's own guide. An add-on's view brings its own through registerView. */
    _graphGuide() {
        const t = (key, fallback) => this._localize(`FANG.Guide.${key}`, fallback);
        return {
            id: "graph",
            icon: "fa-people-group",
            title: t("GraphTitle", "The character graph"),
            intro: t("GraphIntro", "Who knows whom, and how. Characters are tokens, relationships are lines."),
            points: [
                { icon: "fa-up-down-left-right", title: t("MoveTitle", "Getting around"), text: t("MoveText", "Drag the background to move, scroll or pinch to zoom.") },
                { icon: "fa-hand-pointer", title: t("ClickTitle", "Click and right-click"), text: t("ClickText", "A click shows what is known about a character. Right-click or a long press opens the menu with everything you can do there; lines have one too.") },
                { icon: "fa-pen-to-square", title: t("EditTitle", "Edit mode"), text: t("EditText", "Nothing changes until you switch on edit mode with the pen at the top left. Then you can drag characters and use the tools that appear at the top of the graph.") },
                { icon: "fa-user-plus", title: t("AddTitle", "New characters"), text: t("AddText", "In edit mode, drag an actor from the sidebar into the graph. \"Add placeholder\" is for someone who has no actor yet, \"Connect directly\" links two characters with two clicks."), gmOnly: true },
                { icon: "fa-clock-rotate-left", title: t("ChronicleTitle", "Chronicle"), text: t("ChronicleText", "The clock in the rail is the log of what happened. A character's menu opens their own part of it, and you can add entries yourself.") },
                { icon: "fa-circle-question", title: t("RailTitle", "The rail on the left"), text: t("RailText", "Views are on top, tools below. The question mark brings this guide back at any time.") }
            ]
        };
    }

    _activeGuide() {
        if ((this._activeView || "graph") === "graph") return this._graphGuide();
        const view = (game.modules.get("fang")?.api?.extension?._views ?? []).find(v => v.id === this._activeView);
        const guide = typeof view?.guide === "function" ? view.guide(this) : view?.guide;
        return guide ? { id: view.id, ...guide } : null;
    }

    /**
     * Show a guide in the canvas area. Without `force` it only comes while this device has
     * not confirmed it; closing it any other way than with the button means "later".
     */
    showGuide(guide, { force = false } = {}) {
        // Die Anleitung einer anderen Ansicht geht, sobald gewechselt wird, auch wenn für die
        // neue keine kommt. Sonst blieb beim Öffnen direkt in die Quests die Graph-Anleitung
        // über der Quest-Ansicht liegen (21.11.2026).
        const stale = this.element?.querySelector(".canvas-container .fang-guide-panel");
        if (stale && stale.dataset.guide !== guide?.id) stale.remove();
        if (!guide?.id || !this.element) return;
        if (!force) {
            // Never on a screen someone else steers: a window the GM opened on the players'
            // screens or on the monitor at the table, and never on the monitor user at all.
            // There it covered the very picture everyone was meant to look at.
            const monitorName = String(game.settings.get("fang", "monitorDisplayName") || "").trim().toLowerCase();
            if (this._openedRemotely || (monitorName && game.user.name.toLowerCase().includes(monitorName))) return;
            if (this._guidesSeen()[guide.id]) return;
        }
        const host = this.element.querySelector(".canvas-container");
        if (!host) return;
        host.querySelector(".fang-guide-panel")?.remove();
        const esc = (value) => this._escapeHtml(String(value ?? ""));
        const points = (guide.points ?? []).filter(p => !p.gmOnly || game.user.isGM);
        const closeLabel = this._localize("FANG.UI.ClosePanel", "Close");
        const panel = document.createElement("div");
        panel.className = "fang-canvas-prompt-panel fang-guide-panel";
        panel.dataset.guide = guide.id;
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.setAttribute("aria-label", guide.title ?? "");
        panel.tabIndex = -1;
        panel.innerHTML = `
            <div class="fang-canvas-prompt-card">
                <header class="fang-canvas-prompt-header">
                    <h3><i class="fas ${esc(guide.icon || "fa-circle-question")}" aria-hidden="true"></i> ${esc(guide.title)}</h3>
                    <button type="button" class="fang-canvas-prompt-close" title="${esc(closeLabel)}" aria-label="${esc(closeLabel)}"><i class="fas fa-times" aria-hidden="true"></i></button>
                </header>
                <div class="fang-canvas-prompt-body fang-guide-body">
                    ${guide.intro ? `<p class="fang-guide-intro">${esc(guide.intro)}</p>` : ""}
                    <ul class="fang-guide-points">${points.map(p => `
                        <li><span class="fang-guide-icon"><i class="fas ${esc(p.icon || "fa-circle")}" aria-hidden="true"></i></span>
                            <div><strong>${esc(p.title)}</strong><p>${esc(p.text)}</p></div></li>`).join("")}</ul>
                </div>
                <div class="fang-canvas-prompt-actions">
                    <button type="button" class="fang-canvas-prompt-action primary fang-guide-done"><i class="fas fa-check" aria-hidden="true"></i> <span>${esc(this._localize("FANG.Guide.Done", "Got it"))}</span></button>
                </div>
            </div>`;
        host.appendChild(panel);
        // However it is closed, it counts as seen: someone who pushed it away once does not
        // want it back. The question mark in the rail still brings it up on purpose.
        const close = () => { panel.remove(); this._markGuideSeen(guide.id); };
        panel.addEventListener("mousedown", (event) => { if (event.target === panel) close(); });
        panel.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } });
        panel.querySelector(".fang-canvas-prompt-close").addEventListener("click", close);
        panel.querySelector(".fang-guide-done").addEventListener("click", close);
        panel.focus();
    }

    /**
     * Which guides this user has seen. Kept with the user, so it holds on every device they
     * play from; what a device remembered from before still counts.
     */
    _guidesSeen() {
        return { ...(game.settings.get("fang", "guidesSeen") ?? {}), ...(game.user?.getFlag?.("fang", "guidesSeen") ?? {}) };
    }

    async _markGuideSeen(id) {
        if (!id || this._guidesSeen()[id]) return;
        try { await game.settings.set("fang", "guidesSeen", { ...(game.settings.get("fang", "guidesSeen") ?? {}), [id]: true }); } catch (_err) { /* device only */ }
        try { await game.user?.setFlag?.("fang", "guidesSeen", { ...(game.user.getFlag("fang", "guidesSeen") ?? {}), [id]: true }); } catch (_err) { /* the device keeps it */ }
    }

    /** An empty graph says what to do with it instead of showing a blank sheet. */
    _updateEmptyHint() {
        const host = this.element?.querySelector(".canvas-container");
        if (!host) return;
        const empty = !(this.graphData?.nodes?.length);
        let hint = host.querySelector(".fang-empty-hint");
        if (!empty) { hint?.remove(); return; }
        if (!hint) {
            hint = document.createElement("p");
            hint.className = "fang-empty-hint";
            host.appendChild(hint);
        }
        hint.textContent = game.user.isGM
            ? this._localize("FANG.Guide.EmptyGM", "Nobody here yet. Switch on edit mode with the pen at the top left, then drag actors from the sidebar into the graph.")
            : this._localize("FANG.Guide.EmptyPlayer", "Nobody here yet. Your GM has not added any characters.");
    }

    /**
     * The settings of FANG, sorted by what they are about. Each field is built from Foundry's
     * own description of the setting (name, hint, type, range, choices), so it reads and
     * behaves exactly like the module settings, and a new setting only needs a line here.
     * A setting that depends on another is indented under it and muted while that one is off.
     */
    _settingsSections() {
        const t = (key, fallback) => this._localize(key, fallback);
        return [
            { id: "players", icon: "fa-users", title: t("FANG.SettingsPanel.Players", "Players"), items: [
                { key: "allowPlayerEditing" },
                { key: "playerPlaces", parent: "allowPlayerEditing" },
                { key: "collaborativeEditing", parent: "allowPlayerEditing" },
                { key: "playerChronicle" },
                { slot: "permissions" }
            ] },
            { id: "characters", icon: "fa-user-plus", title: t("FANG.SettingsPanel.NewCharacters", "New characters"), items: [
                { key: "defaultHiddenMode" }
            ] },
            { id: "look", icon: "fa-palette", title: t("FANG.SettingsPanel.Look", "Look"), items: [
                { key: "themeVariant" },
                { key: "tokenSize" },
                { key: "nodeImageSource" },
                { key: "nodeImageAutoCrop" },
                { key: "nodeRing" },
                { key: "nodeRingColor", parent: "nodeRing" },
                { key: "nodeRingWidth", parent: "nodeRing" },
                { key: "nodeBackground" },
                { key: "nodeBackgroundColor", parent: "nodeBackground", parentValue: "color" },
                { key: "centerNodeColor" },
                { button: "background" },
                { key: "enableCosmicWind" },
                { key: "cosmicWindStrength", parent: "enableCosmicWind" }
            ] },
            { id: "spotlight", icon: "fa-compass", title: t("FANG.SettingsPanel.Spotlight", "Spotlight"), items: [
                { key: "spotlightSound" },
                { key: "spotlightSoundVolume" }
            ] },
            { id: "table", icon: "fa-chess-board", title: t("FANG.SettingsPanel.Table", "At the table"), items: [
                { key: "inPersonGaming" },
                { key: "monitorDisplayName" }
            ] },
            { id: "modules", icon: "fa-puzzle-piece", title: t("FANG.SettingsPanel.Modules", "Other modules"), items: [
                { key: "diploglassOneWaySync" }
            ] },
            { id: "data", icon: "fa-box-archive", title: t("FANG.SettingsPanel.Data", "Data"), items: [
                { button: "export" },
                { button: "import" }
            ] }
        ];
    }

    /** Render one section of the settings into an element, and wire its fields. */
    _renderSettingsInto(host, section) {
        if (!host || !section || !game.user.isGM) return;
        const t = (key, fallback) => this._localize(key, fallback);
        const esc = (v) => this._escapeHtml(String(v ?? ""));
        const configOf = (key) => game.settings.settings.get(`fang.${key}`);
        const field = (key) => {
            const cfg = configOf(key);
            if (!cfg) return "";
            const id = `fangSet-${key}`;
            const value = game.settings.get("fang", key);
            const name = esc(t(cfg.name, key));
            const hint = cfg.hint ? `<p class="fang-hint">${esc(t(cfg.hint, ""))}</p>` : "";
            const type = cfg.type;
            if (type === Boolean) {
                return `<div class="fang-toggle-row"><label for="${id}">${name}</label><input type="checkbox" id="${id}" data-set="${key}" ${value ? "checked" : ""}></div>${hint}`;
            }
            if (cfg.choices) {
                const options = Object.entries(cfg.choices).map(([v, label]) => `<option value="${esc(v)}" ${String(value) === v ? "selected" : ""}>${esc(t(label, label))}</option>`).join("");
                return `<label for="${id}">${name}</label><select id="${id}" data-set="${key}">${options}</select>${hint}`;
            }
            if (type === Number && cfg.range) {
                return `<div class="fang-range-row"><div class="fang-range-labels"><label for="${id}">${name}</label><span data-set-value="${key}">${esc(value)}</span></div>
                    <input type="range" id="${id}" data-set="${key}" min="${cfg.range.min}" max="${cfg.range.max}" step="${cfg.range.step}" value="${esc(value)}"></div>${hint}`;
            }
            if (type instanceof foundry.data.fields.ColorField || /color/i.test(key)) {
                return `<div class="fang-toggle-row"><label for="${id}">${name}</label><input type="color" id="${id}" data-set="${key}" value="${esc(value?.css ?? value ?? "#d4af37")}"></div>${hint}`;
            }
            if (cfg.filePicker) {
                return `<label for="${id}">${name}</label><div class="fang-set-file"><input type="text" id="${id}" data-set="${key}" value="${esc(value)}">
                    <button type="button" class="fang-set-browse" data-browse="${key}" data-kind="${esc(cfg.filePicker)}" aria-label="${esc(t("FILES.BrowseTooltip", "Browse"))}"><i class="fas fa-folder-open" aria-hidden="true"></i></button></div>${hint}`;
            }
            return `<label for="${id}">${name}</label><input type="text" id="${id}" data-set="${key}" value="${esc(value)}">${hint}`;
        };
        const buttons = {
            background: [`fa-image`, t("FANG.UI.Background.BackgroundConfigTitle", "Background"), t("FANG.UI.Background.Hint", "")],
            export: [`fa-download`, t("FANG.UI.ExportBtn", "Export"), t("FANG.SettingsPanel.ExportHint", "Saves the whole graph as a file.")],
            import: [`fa-file-import`, t("FANG.UI.ImportBtn", "Import"), t("FANG.SettingsPanel.ImportHint", "Replaces the graph with one from a file.")]
        };
        const item = (it) => {
            if (it.slot) return `<div class="fang-set-slot" data-slot="${it.slot}"></div>`;
            if (it.button) {
                const [icon, label, hint] = buttons[it.button];
                return `<div class="fang-set-item"><button type="button" class="btn action-btn fang-btn-block fang-set-action" data-action-set="${it.button}"><i class="fas ${icon}" aria-hidden="true"></i> ${esc(label)}</button>
                    ${it.button === "import" ? `<input type="file" class="fang-set-import" accept=".json" hidden>` : ""}${hint ? `<p class="fang-hint">${esc(hint)}</p>` : ""}</div>`;
            }
            if (!configOf(it.key)) return "";
            return `<div class="fang-set-item${it.parent ? " is-sub" : ""}" data-item="${it.key}" ${it.parent ? `data-parent="${it.parent}"` : ""} ${it.parentValue ? `data-parent-value="${it.parentValue}"` : ""}>${field(it.key)}</div>`;
        };
        host.innerHTML = `<h2 class="fang-set-heading"><i class="fas ${section.icon}" aria-hidden="true"></i> ${esc(section.title)}</h2>
            <div class="fang-set-body">${section.items.map(item).join("")}</div>`;

        const syncParents = () => host.querySelectorAll(".fang-set-item[data-parent]").forEach(el => {
            // A switch turns its children on; a choice does so only for the value named.
            const parent = game.settings.get("fang", el.dataset.parent);
            const on = el.dataset.parentValue ? parent === el.dataset.parentValue : !!parent;
            el.classList.toggle("is-off", !on);
            el.querySelectorAll("input, select, button").forEach(c => { c.disabled = !on; });
        });
        const store = async (key, value) => {
            await game.settings.set("fang", key, value);
            if (key === "allowPlayerEditing") ui.notifications.info(game.i18n.localize(value ? "FANG.Messages.PlayersCanEdit" : "FANG.Messages.PlayersCannotEdit"));
            syncParents();
        };
        host.querySelectorAll("[data-set]").forEach(el => {
            const key = el.dataset.set;
            const cfg = configOf(key);
            if (el.type === "checkbox") el.addEventListener("change", () => store(key, el.checked));
            else if (el.type === "range") {
                el.addEventListener("input", () => { const shown = host.querySelector(`[data-set-value="${key}"]`); if (shown) shown.textContent = el.value; });
                el.addEventListener("change", () => store(key, Number(el.value)));
            } else if (cfg?.type === Number) el.addEventListener("change", () => store(key, Number(el.value)));
            else el.addEventListener("change", () => store(key, el.value));
        });
        host.querySelectorAll(".fang-set-browse").forEach(btn => btn.addEventListener("click", () => {
            const input = host.querySelector(`[data-set="${btn.dataset.browse}"]`);
            new foundry.applications.apps.FilePicker.implementation({
                type: btn.dataset.kind || "any", current: input?.value || "",
                callback: (path) => { if (input) { input.value = path; store(btn.dataset.browse, path); } }
            }).render(true);
        }));
        host.querySelector('[data-action-set="background"]')?.addEventListener("click", () => new FangBackgroundConfig(this).render({ force: true }));
        host.querySelector('[data-action-set="export"]')?.addEventListener("click", (event) => this._onExportGraph(event));
        const importInput = host.querySelector(".fang-set-import");
        host.querySelector('[data-action-set="import"]')?.addEventListener("click", () => importInput?.click());
        importInput?.addEventListener("change", (event) => this._onImportGraph(event));
        syncParents();
        // Rights of an add-on sit with the rights of FANG, in the players' section.
        const slot = host.querySelector('[data-slot="permissions"]');
        if (slot) Hooks.callAll("fang.permissionsRender", this, slot);
    }

    /** The settings, in a window of their own with room for them. */
    openSettingsWindow() {
        if (!game.user.isGM) return;
        this._settingsWindow ??= new FangSettingsWindow(this);
        this._settingsWindow.render({ force: true });
    }

    /** Switch the canvas area to a view. `options` go to the view's own `open`. */
    showView(id, options = {}) {
        const views = game.modules.get("fang")?.api?.extension?._views ?? [];
        const next = id === "graph" ? null : views.find(v => v.id === id);
        if (id !== "graph" && !next) return;
        this._closeSidebarPanel();
        const current = views.find(v => v.id === this._activeView);
        if (current && current !== next) current.close?.(this);
        this._activeView = id;
        this._markActiveView();
        next?.open?.(this, options);
        this.showGuide(this._activeGuide());
    }

    /** Buttons extensions registered through the module api, drawn into the rail. */
    _renderExtensionRailButtons() {
        this._renderViewRailButtons();
        const host = this.element?.querySelector("#fangRailExtensions");
        if (!host) return;
        host.innerHTML = "";
        const bottom = this.element.querySelector("#fangRailExtensionsBottom");
        if (bottom) bottom.innerHTML = "";
        const buttons = game.modules.get("fang")?.api?.extension?._railButtons ?? [];
        for (const def of buttons) {
            if (def.gmOnly && !game.user.isGM) continue;
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "fang-rail-btn";
            btn.id = `fangRailExt-${def.id}`;
            const label = typeof def.label === "function" ? def.label() : def.label;
            btn.title = label; btn.dataset.tooltip = label; btn.setAttribute("aria-label", label);
            btn.innerHTML = `<i class="fas ${this._escapeHtml(def.icon || "fa-puzzle-piece")}" aria-hidden="true"></i>`;
            btn.addEventListener("click", (event) => { event.preventDefault(); this._closeSidebarPanel(); def.onClick?.(this); });
            // "bottom" is for what is seldom needed: it sits apart, at the foot of the rail.
            (def.position === "bottom" && bottom ? bottom : host).appendChild(btn);
        }
    }

    async _releaseMyLock() {
        const entry = game.journal.getName("FANG Graph");
        const lock = entry?.getFlag("fang", "editLock");
        if (lock && lock.userId === game.user.id) {
            if (game.user.isGM) {
                await entry.unsetFlag("fang", "editLock");
                game.socket.emit("module.fang", { action: "lockStatusUpdate" });
            } else {
                game.socket.emit("module.fang", { action: "requestReleaseLock", payload: { userId: game.user.id } });
            }
        }
    }

    // --- Edit Lock System ---

    async _onToggleEditLock() {
        // Collaborative mode: the button is a switch of your own, nobody else is affected.
        if (this._isCollaborativeMode()) {
            this._localEditMode = !this._localEditMode;
            if (!this._localEditMode) {
                this._quickConnectMode = false;
                this._quickConnectSourceId = null;
                this._updateQuickConnectButtonState();
            }
            this._updateLockUI();
            return;
        }
        const entry = await this.getJournalEntry();
        if (!entry) return;

        const currentLock = entry.getFlag("fang", "editLock");
        const isLocked = !!currentLock;
        const iAmLockHolder = isLocked && currentLock.userId === game.user.id;

        if (iAmLockHolder) {
            // Release the lock
            if (game.user.isGM) {
                await entry.unsetFlag("fang", "editLock");
                game.socket.emit("module.fang", { action: "lockStatusUpdate" });
                this.render();
            } else {
                game.socket.emit("module.fang", { action: "requestReleaseLock", payload: { userId: game.user.id } });
            }
        } else {
            // Take the lock
            if (game.user.isGM) {
                // Edit-Lock-Race protection: if someone else holds the lock,
                // ask for confirmation before stomping. Re-fetch the flag to minimise race window.
                const freshLock = entry.getFlag("fang", "editLock");
                if (freshLock && freshLock.userId !== game.user.id) {
                    const otherName = freshLock.userName || this._localize("FANG.Messages.OtherUser", "another user");
                    const confirmMsg = this._localize("FANG.Messages.LockStompConfirm", "{user} is currently editing. Take over anyway?").replace("{user}", otherName);
                    const result = await this._openCanvasPrompt({
                        title: this._localize("FANG.Messages.LockStompTitle", "Take over edit lock?"),
                        icon: "fa-lock",
                        body: confirmMsg,
                        actions: [
                            { id: "yes", label: this._localize("FANG.Dialogs.BtnYes", "Yes"), icon: "fa-check", className: "primary" },
                            { id: "no",  label: this._localize("FANG.Dialogs.BtnNo",  "No"),  icon: "fa-times" }
                        ]
                    });
                    if (result !== "yes") return;
                }
                // Editing always happens on the real layout, never on a temporary grouped
                // view. The grouped positions are locked and not the true ones, so editing
                // there would be editing a picture. Taking the edit lock snaps the view back
                // to normal first (_setGroupingMode shows its own "grouping reset" notice).
                if (this._groupingMode !== "none") this._setGroupingMode("none");
                await entry.setFlag("fang", "editLock", {
                    userId: game.user.id,
                    userName: game.user.name,
                    time: Date.now()
                });
                game.socket.emit("module.fang", { action: "lockStatusUpdate" });
                this.render();
            } else {
                game.socket.emit("module.fang", { action: "requestLock", payload: { userId: game.user.id, userName: game.user.name } });
            }
        }
    }

    async _onForceReleaseLock() {
        if (!game.user.isGM) return;
        const entry = await this.getJournalEntry();
        if (!entry) return;

        await entry.unsetFlag("fang", "editLock");

        game.socket.emit("module.fang", { action: "lockStatusUpdate" });
        this.render();
    }

    _setButtonTooltip(button, text) {
        if (!button) return;
        button.title = text;
        button.setAttribute("data-tooltip", text);
        button.setAttribute("aria-label", text);
    }

    _getLockDisplayName(lock) {
        if (!lock) return game.i18n.localize("FANG.Dropdowns.Unknown");
        const user = game.users?.get?.(lock.userId);
        const character = user?.character;
        if (character) {
            const node = this.graphData?.nodes?.find(n => n.actorId === character.id || n.id === character.id);
            if (node) return this._getSafeNodeName(node);
            if (character.name) return character.name;
        }
        return lock.userName || user?.name || game.i18n.localize("FANG.Dropdowns.Unknown");
    }

    _updateLockUI() {
        this._syncLayoutRole();
        this._updateLockUICore();
        Hooks.callAll("fang.lockUI", this, {
            banner: this.element?.querySelector("#fang-lock-banner") ?? null,
            lockText: this.element?.querySelector("#lock-text") ?? null,
            collaborative: this._isCollaborativeMode()
        });
    }

    _updateLockUICore() {
        const entry = game.journal.getName("FANG Graph");
        const lock = entry?.getFlag("fang", "editLock");

        const banner = this.element.querySelector("#fang-lock-banner");
        const lockText = this.element.querySelector("#lock-text");
        const btnToggleLock = this.element.querySelector("#btnToggleLock");
        const btnText = this.element.querySelector("#lock-btn-text");
        const btnIcon = btnToggleLock?.querySelector("i");
        const bannerIcon = banner.querySelector(".lock-info i");
        const btnForce = this.element.querySelector("#btnForceRelease");
        const sidebar = this.element.querySelector(".sidebar");

        // New Canvas UI
        const canvasIndicator = this.element.querySelector("#fang-canvas-lock-indicator");
        const canvasText = this.element.querySelector("#canvas-lock-text");
        const canvasEditTools = this.element.querySelector("#fang-canvas-edit-tools");

        if (!banner || !lockText || !btnToggleLock) return;

        // Collaborative mode: there is no lock to show. Everyone who may edit, edits;
        // the merge sorts out who changed what. Show who else is in the graph instead.
        if (this._isCollaborativeMode()) {
            banner.classList.remove("no-editor", "i-am-editor", "someone-else-editing", "hidden");
            banner.classList.add("collaborative");
            btnForce?.classList.add("hidden");
            canvasIndicator?.classList.add("hidden");
            if (bannerIcon) bannerIcon.className = "fas fa-users";

            const mayEdit = game.user.isGM || game.settings.get("fang", "allowPlayerEditing");
            const gmOnline = game.user.isGM || game.users.some(u => u.isGM && u.active);
            if (!gmOnline) this._localEditMode = false;
            const editing = mayEdit && gmOnline && !!this._localEditMode;

            // The button is a switch of your own in this mode; it locks nobody out.
            btnToggleLock.classList.toggle("hidden", !mayEdit || !gmOnline);
            btnToggleLock.style.display = mayEdit && gmOnline ? "flex" : "none";
            btnToggleLock.classList.toggle("active", editing);
            btnText.textContent = game.i18n.localize(editing ? "FANG.UI.EditModeOff" : "FANG.UI.EditMode");
            if (btnIcon) btnIcon.className = editing ? "fas fa-eye" : "fas fa-pen-to-square";
            this._setButtonTooltip(btnToggleLock, game.i18n.localize(editing ? "FANG.UI.EditModeOff" : "FANG.UI.EditMode"));
            canvasEditTools?.classList.toggle("hidden", !editing);
            sidebar?.classList.toggle("sidebar-locked", !editing && !game.user.isGM);

            const others = game.users.filter(u => u.active && u.id !== game.user.id && (u.isGM || game.settings.get("fang", "allowPlayerEditing")));
            lockText.textContent = !gmOnline
                ? game.i18n.localize("FANG.Messages.NoGMOnline")
                : others.length
                    ? this._localize("FANG.UI.CollaborativeWith", "Collaborative editing — also here: {users}")
                          .replace("{users}", others.map(u => this._personLabel(u)).join(", "))
                    : this._localize("FANG.UI.CollaborativeAlone", "Collaborative editing");
            return;
        }

        // Reset classes and visibility
        banner.classList.remove("no-editor", "i-am-editor", "someone-else-editing", "collaborative");
        banner.classList.add("hidden"); // Default hidden for GM
        sidebar?.classList.remove("sidebar-locked");


        if (btnForce) btnForce.classList.add("hidden");
        if (canvasIndicator) canvasIndicator.classList.add("hidden");
        if (canvasEditTools) canvasEditTools.classList.add("hidden");
        if (bannerIcon) bannerIcon.className = "fas fa-lock-open";
        this._setButtonTooltip(btnToggleLock, game.i18n.localize("FANG.UI.EditMode"));
        this._setButtonTooltip(btnForce, game.i18n.localize("FANG.UI.ForceRelease"));

        if (!lock) {
            this._quickConnectMode = false;
            this._quickConnectSourceId = null;
            this._updateQuickConnectButtonState();
            // NO ACTIVE LOCK - Everyone is blocked for editing by default
            banner.classList.add("no-editor");
            lockText.textContent = game.i18n.localize("FANG.UI.NoEditor");
            btnText.textContent = game.i18n.localize("FANG.UI.EditMode");
            btnIcon.className = "fas fa-pen-to-square";
            btnToggleLock.classList.remove("active");
            this._setButtonTooltip(btnToggleLock, game.i18n.localize("FANG.UI.EditMode"));


            const allowPlayerEdit = game.settings.get("fang", "allowPlayerEditing");
            if (!game.user.isGM) {
                banner.classList.remove("hidden");
                btnToggleLock.style.display = allowPlayerEdit ? "flex" : "none";
                // Players have no View/Advanced anyway, so we can lock their whole sidebar for simplicity
                sidebar?.classList.add("sidebar-locked");
            } else {
                // GM: Show the button even if no lock, so they can take it
                banner.classList.remove("hidden");
                btnToggleLock.style.display = "flex";
            }
        } else {
            // ACTIVE LOCK
            const iAmEditor = lock.userId === game.user.id;
            const someoneElse = !iAmEditor;
            const lockUser = this._getLockDisplayName(lock);

            if (iAmEditor) {
                // I AM THE EDITOR
                banner.classList.remove("hidden");
                banner.classList.add("i-am-editor");
                lockText.textContent = lockUser;
                btnText.textContent = game.i18n.localize("FANG.UI.ReleaseLock");
                btnIcon.className = "fas fa-lock-open";
                btnToggleLock.classList.add("active");
                btnToggleLock.style.display = "flex";
                this._setButtonTooltip(btnToggleLock, game.i18n.localize("FANG.UI.ReleaseLock"));
                if (bannerIcon) bannerIcon.className = "fas fa-lock";
                if (canvasEditTools) canvasEditTools.classList.remove("hidden");
            } else {
                this._quickConnectMode = false;
                this._quickConnectSourceId = null;
                this._updateQuickConnectButtonState();
                // SOMEONE ELSE IS EDITING
                banner.classList.remove("hidden");
                banner.classList.add("someone-else-editing");
                lockText.textContent = game.i18n.format("FANG.UI.CurrentlyEditing", { user: lockUser });
                btnToggleLock.style.display = "none";
                if (bannerIcon) bannerIcon.className = "fas fa-lock";

                if (game.user.isGM) {
                } else {
                    sidebar?.classList.add("sidebar-locked");
                }

                if (game.user.isGM && btnForce) {
                    btnForce.classList.remove("hidden");
                }

                // Show floating indicator on canvas for everyone except the editor
                if (canvasIndicator && canvasText) {
                    canvasIndicator.classList.remove("hidden");
                    canvasText.textContent = game.i18n.format("FANG.UI.CurrentlyEditing", { user: lockUser });
                }
            }
        }
    }
}
