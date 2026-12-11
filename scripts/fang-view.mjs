/**
 * Was ein Nutzer von FANG sehen darf, als reine Funktionen ohne `game`.
 *
 * Bis zum 23.11.2026 stand diese Logik verteilt in `fang-app.js`, jede Prüfung an der Stelle,
 * an der die Oberfläche sie brauchte. Für die Oberfläche genügte das. Für ein Programm, das
 * für einen anderen Nutzer liest (eine Begleit-App oder ein Zusatzmodul), fehlte eine Stelle,
 * die sagt: „Das hier, und nur das, sieht Spieler X.“ Hätte jedes solche Programm die Regeln
 * nachgebaut, wäre mit der nächsten FANG-Version ein Spoiler entstanden.
 *
 * Deshalb gilt hier:
 *
 * - **Weiße Listen statt schwarzer.** Eine Projektion übernimmt nur Felder, die genannt sind.
 *   Ein neues Feld am Knoten (morgen vielleicht ein Geheimnis) erscheint erst, wenn jemand es
 *   hier ausdrücklich freigibt.
 * - **`fang-app.js` ruft dieselben Funktionen.** Was die Oberfläche zeigt und was
 *   `view.forUser` liefert, kommt aus einer Quelle.
 * - **Ohne `game`, damit es in Node prüfbar ist** (`tools/fang-view-test.mjs`). Ein Nutzer ist
 *   hier `{ id, isGM, ownedActorIds }`, keine Foundry-Instanz.
 *
 * Das ist eine Grenze für das, was gezeigt und weitergegeben wird, keine Verschlüsselung:
 * Foundry liefert jedem Client alle Dokumente, wer die Konsole bedient, liest sie.
 */

const asList = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (v === undefined || v === null ? "" : String(v));

/** Übernimmt aus `source` nur die genannten Felder, die gesetzt sind. */
function pick(source, keys) {
    const out = {};
    for (const key of keys) {
        if (source?.[key] !== undefined) out[key] = clone(source[key]);
    }
    return out;
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Ob der Nutzer Besitzer eines Akteurs ist. Akzeptiert Kennung oder `Actor.<id>`. */
export function ownsActor(user, actorRef) {
    if (!user || !actorRef) return false;
    const id = String(actorRef).startsWith("Actor.") ? String(actorRef).slice(6) : String(actorRef);
    return asList(user.ownedActorIds).includes(id);
}

// --- Figuren --------------------------------------------------------------------------------

/** `gmOnly` heißt für Spieler: gibt es nicht. Eine verdeckte Figur ist dagegen sichtbar, als Fassade. */
export function canSeeNode(node, user) {
    if (!node) return false;
    if (!user?.isGM && node.gmOnly === true) return false;
    return true;
}

export function isNodeHidden(node, user) {
    return !!node?.hidden && !user?.isGM;
}

export function nodeName(node, user, unknown = "Unknown") {
    if (!node) return unknown;
    if (isNodeHidden(node, user)) return node.displayName || unknown;
    return node.name || unknown;
}

/** Quest-Verweise am Knoten, wie das Quest-Panel von FANG sie einem Nutzer zeigt. */
export function nodeQuestsFor(node, user) {
    if (!canSeeNode(node, user)) return [];
    if (isNodeHidden(node, user) && node.showHiddenQuestsToPlayers === false) return [];
    return asList(node.questUuids).filter(q => q && (user?.isGM || q.visibleToPlayers !== false));
}

/** Felder einer sichtbaren Figur, die ein Spieler bekommt. */
const NODE_OPEN = ["id", "actorId", "name", "role", "lore", "img", "imgView", "imageSource", "playerNotes", "conditions",
    "isCenter", "isPlaceholder", "placeholderType", "x", "y", "ring", "ringColor", "playerLorePageId", "shape"];
/** Felder einer verdeckten Figur: nur die Fassade, kein Akteur, kein Bild, keine Beschreibung. */
const NODE_HIDDEN = ["id", "playerNotes", "conditions", "isPlaceholder", "placeholderType", "x", "y", "shape"];

/**
 * Eine Figur, wie der Nutzer sie sieht, oder `null`. Die Spielleitung bekommt alles.
 * `ctx.factionIds` und `ctx.zoneIds` sind die Fraktionen und Orte, die der Nutzer sieht.
 * `ctx.imageOf(node)` ist das Bild, das FANG für die Figur zeichnet (Token oder Porträt des
 * Akteurs, sonst das gespeicherte); eine verdeckte Figur hat keins (`imageSrc: null`).
 */
export function projectNode(node, user, ctx = {}) {
    if (!canSeeNode(node, user)) return null;
    const imageOf = (n) => (ctx.imageOf ? (ctx.imageOf(n) ?? null) : null);
    if (user?.isGM) return { ...clone(node), imageSrc: imageOf(node) };
    const hidden = isNodeHidden(node, user);
    const out = pick(node, hidden ? NODE_HIDDEN : NODE_OPEN);
    out.imageSrc = hidden ? null : imageOf(node);
    out.name = nodeName(node, user, ctx.unknown);
    out.hidden = hidden;
    // Eine verdeckte Figur zeigt keine Rolle (siehe Beschriftung im Graphen); ihre Fraktion
    // trägt sie wie jede andere, aber nur, wenn die Fraktion selbst sichtbar ist.
    const factionIds = asList(node.factionIds).length ? node.factionIds : (node.factionId ? [node.factionId] : []);
    out.factionIds = factionIds.map(String).filter(id => !ctx.factionIds || ctx.factionIds.has(id));
    out.zoneId = node.zoneId && (!ctx.zoneIds || ctx.zoneIds.has(node.zoneId)) ? node.zoneId : null;
    out.quests = nodeQuestsFor(node, user).map(q => pick(q, ["uuid", "name", "status"]));
    return out;
}

// --- Verbindungen und Fraktionen -------------------------------------------------------------

const endId = (end) => (end && typeof end === "object" ? end.id : end);

/**
 * Eine Verbindung „nur SL“ oder mit `hidden` (so setzen sie API und MCP) sieht kein Spieler.
 * `hidden` galt bis 14.2612.3 nirgends, und die Verbindung stand mit Beschriftung im Graphen.
 */
export function isLinkGmOnly(link) {
    return link?.gmOnly === true || link?.hidden === true;
}

export function canSeeLink(link, nodesById, user) {
    if (!link) return false;
    if (!user?.isGM && isLinkGmOnly(link)) return false;
    return canSeeNode(nodesById.get(endId(link.source)), user) && canSeeNode(nodesById.get(endId(link.target)), user);
}

// itemRel: FANG Premium markiert so, wem ein Gegenstand gehört ("owns").
const LINK_OPEN = ["id", "label", "info", "directional", "relationshipType", "type", "pairKey", "questStatus", "itemRel"];

export function projectLink(link, nodesById, user) {
    if (!canSeeLink(link, nodesById, user)) return null;
    if (user?.isGM) return { ...clone(link), source: endId(link.source), target: endId(link.target) };
    return { ...pick(link, LINK_OPEN), source: endId(link.source), target: endId(link.target) };
}

export function canSeeFaction(faction, user) {
    if (!faction) return false;
    return !!user?.isGM || faction.playerVisible !== false;
}

// x und y: Eine Fraktion ist im Graphen eine eigene Nabe, an der ihre Mitglieder hängen.
const FACTION_OPEN = ["id", "name", "color", "description", "icon", "img", "showLinesForPlayers", "showInLegendForPlayers", "x", "y"];

export function projectFaction(faction, user) {
    if (!canSeeFaction(faction, user)) return null;
    return user?.isGM ? clone(faction) : pick(faction, FACTION_OPEN);
}

/**
 * Was der Bearbeitungsdialog einer Figur anbieten darf: nur Fraktionen, die der Nutzer sehen
 * darf, auch wenn die Figur in einer verdeckten Mitglied ist. Eine verdeckte Fraktion im
 * Dialog verrät sonst genau das, was die Spielleitung verborgen hat.
 */
export function editableFactionIds(nodeFactionIds, factionsById, user) {
    return (nodeFactionIds || []).filter(id => canSeeFaction(factionsById.get(id), user));
}

/**
 * Die Fraktionen nach dem Speichern: die gewählten sichtbaren, dazu jede verdeckte, die der
 * Nutzer nie gesehen hat, unverändert. War die Hauptfraktion (die erste) verdeckt, bleibt sie
 * vorn, sonst verschöbe ein Speichern des Spielers die Gruppierung der Spielleitung.
 */
export function mergeFactionChoice(nodeFactionIds, chosenIds, factionsById, user) {
    const original = nodeFactionIds || [];
    const chosen = (chosenIds || []).filter(id => canSeeFaction(factionsById.get(id), user));
    // Eine Fraktion, die es nicht mehr gibt, gilt nicht als verdeckt: Sie fällt weg wie bisher.
    const hidden = original.filter(id => factionsById.has(id) && !canSeeFaction(factionsById.get(id), user));
    const primaryHidden = hidden.includes(original[0]);
    const result = primaryHidden ? [original[0], ...chosen, ...hidden.slice(1)] : [...chosen, ...hidden];
    return [...new Set(result)];
}

/**
 * Die Beziehungsarten, mit denen der Graph Verbindungen zeichnet (Farbe, Strichmuster).
 * Ein Spieler bekommt nur die Arten, die eine Verbindung in seiner Sicht trägt: Der Name einer
 * eigenen Art (`Verrat`) kann schon zu viel sagen.
 */
const REL_TYPE_OPEN = ["id", "label", "color", "dash"];

/**
 * Die Arten, die ein Spieler beim Bearbeiten einer Verbindung wählen darf: die Standardarten,
 * die jeder kennt, die Arten auf Verbindungen, die er sieht, und die aktuelle der Verbindung.
 * Eine eigene Art der Spielleitung („Verrat“) taucht sonst in der Auswahl auf, bevor sie
 * irgendwo im Graphen steht.
 */
export function editableRelationshipTypes(types, visibleLinks, defaultIds, currentId, user) {
    const list = asList(types).filter(t => t?.id);
    if (user?.isGM) return list;
    const allowed = new Set([...(defaultIds || []), ...asList(visibleLinks).map(l => l?.relationshipType).filter(Boolean)]);
    if (currentId) allowed.add(currentId);
    return list.filter(t => allowed.has(t.id));
}

export function projectRelationshipTypes(types, links, user) {
    const list = asList(types).filter(t => t?.id);
    if (user?.isGM) return clone(list);
    const used = new Set(asList(links).map(l => l?.relationshipType).filter(Boolean));
    return list.filter(t => used.has(t.id)).map(t => pick(t, REL_TYPE_OPEN));
}

// --- Orte ------------------------------------------------------------------------------------

/**
 * Die Orte, die ein Spieler kennt: selbst angelegt, oder eine Figur, die er sieht, gehört dort
 * hin. `extra` sind Orte, die ein Zusatzmodul hinzufügt (Hook `fang.zonesKnown`, etwa eine
 * Reise in der Chronik). Einen Raum zu kennen heißt nicht, das Haus zu kennen.
 */
export function knownZoneIds(zones, nodes, user, extra = []) {
    const known = new Set(asList(extra).map(String));
    for (const z of asList(zones)) if (z?.createdBy && z.createdBy === user?.id) known.add(z.id);
    for (const node of asList(nodes)) if (node?.zoneId && canSeeNode(node, user)) known.add(node.zoneId);
    return known;
}

export function canSeeZone(zone, user, known = new Set()) {
    if (!zone) return false;
    if (user?.isGM) return true;
    if (zone.playerVisible === false) return false;
    if (zone.reveal !== "visited") return true;
    return known.has(zone.id);
}

export function zoneName(zone, user) {
    if (!zone) return "";
    if (!user?.isGM && zone.hidden) return zone.displayName || "???";
    return zone.name;
}

const ZONE_OPEN = ["id", "type", "color", "description", "img", "imgView", "bannerView", "reveal"];
const ZONE_HIDDEN = ["id", "type", "color", "reveal"];

/** Ein Ort, wie der Nutzer ihn sieht. Liegt er in einem Ort, den der Nutzer nicht kennt, steht er oben. */
export function projectZone(zone, user, visibleIds) {
    if (user?.isGM) return clone(zone);
    const out = pick(zone, zone.hidden ? ZONE_HIDDEN : ZONE_OPEN);
    out.name = zoneName(zone, user);
    out.hidden = !!zone.hidden;
    out.parentId = zone.parentId && visibleIds.has(zone.parentId) ? zone.parentId : null;
    return out;
}

// --- Chronik ---------------------------------------------------------------------------------

/**
 * Für wen ein Eintrag gedacht ist, über „alle Spieler“ hinaus. `onlyFor` nennt Akteure
 * (Kennung oder `Actor.<id>`); dann lesen den Eintrag nur deren Besitzer und die Spielleitung.
 * Gebraucht für die Einträge einer persönlichen Quest: Deren Abschluss stand bis zum 23.11.2026
 * für alle Spieler in der Chronik, sobald die Quest gelöscht oder FANG Premium aus war.
 */
export function entryAudienceAllows(entry, user) {
    if (user?.isGM) return true;
    const only = asList(entry?.onlyFor);
    if (!only.length) return true;
    return only.some(ref => ownsActor(user, ref));
}

/**
 * Ein verdeckter Eintrag (`concealed`) steht schon in der Chronik, lesen können ihn aber nur
 * sein Verfasser und die Spielleitung, bis er aufgedeckt wird. Für alle anderen gibt es ihn
 * nicht, auch nicht als Platzhalter: Schon „hier fehlt etwas“ verriete, dass es etwas gibt.
 * Gebraucht für einen Rückblick, den ein Spieler vorab schreibt und später zeigt.
 */
export function entryConcealAllows(entry, user) {
    if (!entry?.concealed || user?.isGM) return true;
    return !!entry.authorUserId && entry.authorUserId === user?.id;
}

/**
 * Ob ein Eintrag für den Nutzer sichtbar ist, nach den Regeln von FANG selbst: Spielleitung
 * alles; Spieler nur `players`, nur wenn `onlyFor` sie einschließt, einen verdeckten nur als
 * Verfasser, und nicht, wenn alle Figuren, auf die er verweist, für sie unsichtbar sind.
 */
export function canSeeEntry(entry, user, nodesById) {
    if (!entry) return false;
    if (user?.isGM) return true;
    if (entry.visibility !== "players") return false;
    if (!entryAudienceAllows(entry, user)) return false;
    if (!entryConcealAllows(entry, user)) return false;
    const nodeRefs = asList(entry.refs).filter(ref => ref?.type === "node");
    if (nodeRefs.length && !nodeRefs.some(ref => canSeeNode(nodesById.get(ref.id), user))) return false;
    const showsSomething = str(entry.playerText).trim() || entry.recapPageId || str(entry.title).trim();
    return !!showsSomething;
}

const ENTRY_OPEN = ["id", "origin", "type", "kind", "createdAt", "updatedAt", "orderKey", "gameDate", "knownSince",
    "visibility", "title", "authorName", "editableByPlayers", "concealed"];

/**
 * Ein Eintrag, wie der Nutzer ihn liest, oder `null`. Ohne `gmText`, ohne `payload` (dessen
 * Felder gibt ein Zusatzmodul über `fang.viewForUser` frei, das sie kennt), ohne die Kennung
 * eines fremden Autors, und eine Rückblick-Seite nur, wenn `ctx.canReadPage(id)` es erlaubt.
 */
export function projectEntry(entry, user, ctx = {}) {
    const nodesById = ctx.nodesById ?? new Map();
    if (!canSeeEntry(entry, user, nodesById)) return null;
    if (ctx.entryVisible && ctx.entryVisible(entry) === false) return null;
    // Der Text der Rückblick-Seite, wo der Nutzer die Seite lesen darf.
    const recapHtml = (id) => (id && ctx.pageContent ? str(ctx.pageContent(id)) : undefined);
    if (user?.isGM) {
        const all = clone(entry);
        if (entry.recapPageId && ctx.pageContent) all.recapHtml = recapHtml(entry.recapPageId);
        return all;
    }
    const out = pick(entry, ENTRY_OPEN);
    out.text = str(entry.playerText);
    out.mine = !!entry.authorUserId && entry.authorUserId === user?.id;
    if (out.mine) out.authorUserId = user.id;
    out.canEdit = out.mine && entry.editableByPlayers !== false;
    out.recapPageId = entry.recapPageId && ctx.canReadPage?.(entry.recapPageId) ? entry.recapPageId : null;
    out.hasRecap = !!entry.recapPageId;
    if (out.recapPageId && ctx.pageContent) out.recapHtml = recapHtml(out.recapPageId);
    out.refs = [];
    for (const ref of asList(entry.refs)) {
        if (ref?.type === "node") {
            const node = nodesById.get(ref.id);
            if (!canSeeNode(node, user)) continue;
            out.refs.push({ type: "node", id: ref.id, label: nodeName(node, user, ctx.unknown), canFocus: !isNodeHidden(node, user) });
        } else if (ref?.type === "faction") {
            const faction = ctx.factionsById?.get(ref.id);
            if (!canSeeFaction(faction, user)) continue;
            out.refs.push({ type: "faction", id: ref.id, label: faction.name || "", canFocus: false });
        }
        // Verweise auf Journale und Quests tragen Kennungen, die ein Spieler nicht braucht.
    }
    out.payload = {};
    return out;
}

// --- Rechte ----------------------------------------------------------------------------------

/**
 * Was ein Nutzer in FANG ändern darf, nach den Welteinstellungen. Die Tischanzeige
 * (`user.isMonitor`) schreibt keine Chronik, wie in FANGs eigenem Fenster.
 */
export function rightsFor(settings, user) {
    if (user?.isGM) return { graph: true, places: true, chronicle: true, notes: true };
    const allowGraph = settings?.allowPlayerEditing === true;
    return {
        graph: allowGraph,
        places: allowGraph && settings?.playerPlaces === true,
        chronicle: settings?.playerChronicle !== false && !user?.isMonitor,
        notes: true
    };
}

/**
 * Darf ein Spieler diesen Chronik-Eintrag ändern? Nur seinen eigenen, nur einen für Spieler
 * sichtbaren, und nur, wenn er änderbar ist. `userId` kommt aus dem Socket (vom Server
 * gesetzt), nicht aus dem, was der Spieler mitschickt.
 */
export function playerMayEditEntry(entry, userId) {
    if (!entry || !userId) return false;
    if (entry.visibility !== "players" || entry.editableByPlayers === false) return false;
    return entry.authorUserId === userId;
}

// --- Persönliche Notizen ---------------------------------------------------------------------

/**
 * Ob eine bereinigte Notiz leer ist. Leer heißt: kein sichtbarer Text, kein Bild, kein
 * Verweis. Eine leere Notiz wird nicht gespeichert, sondern gelöscht.
 */
export function isEmptyNote(cleanHtml) {
    const html = str(cleanHtml).trim();
    const visible = html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();
    return !visible && !/<img|@UUID/i.test(html);
}

/**
 * Darf `caller` die Notiz von `target` zu `node` lesen oder schreiben? `null` heißt ja,
 * sonst der Grund: `not-gm` (nur eine Spielleitung handelt für andere), `no-user`,
 * `no-node`, `not-visible` (die Figur liegt nicht in der Sicht des Nutzers, dieselbe Regel
 * wie in `viewFor`). Wer für sich selbst schreibt, braucht keine Spielleitung zu sein.
 * `rule` gilt für Notizen an etwas anderem als einer Figur: `missing` ist dann der Grund,
 * wenn es fehlt, `visible(subject, target)` die Regel der Sicht.
 */
export function noteAccess(caller, target, node, rule = {}) {
    if (!target?.id) return "no-user";
    if (!caller?.isGM && caller?.id !== target.id) return "not-gm";
    if (!node) return rule.missing ?? "no-node";
    if (!(rule.visible ?? canSeeNode)(node, target)) return "not-visible";
    return null;
}

/**
 * Notizen im Namen eines anderen Nutzers lesen und schreiben (`api.view.asUser(id).notes`).
 * Hier ohne `game`: Was Foundry beiträgt, kommt als Funktion herein, damit der ganze Ablauf
 * in Node prüfbar ist.
 *
 * `deps`: `caller` (wer aufruft, `{ id, isGM }`), `target()` (der Nutzer als
 * `{ id, isGM, ownedActorIds }` oder `null`), `node(nodeId)`, `read(nodeId)` (die gespeicherte
 * Notiz `{ html, updated }` oder `null`), `save(nodeId, html)` (FANGs eigenes Speichern:
 * bereinigt, leer löscht, Hook).
 *
 * Jeder Aufruf endet mit `{ ok: true, … }` oder `{ ok: false, reason }`, nie mit einem Fehler.
 */
export function notesAs(deps) {
    const access = async (nodeId) => {
        const target = await deps.target();
        const node = target ? await deps.node(nodeId) : null;
        return noteAccess(deps.caller, target, node, deps.rule ? await deps.rule() : {});
    };
    return {
        get: async (nodeId) => {
            const reason = await access(nodeId);
            if (reason) return { ok: false, reason };
            const note = await deps.read(nodeId);
            return { ok: true, html: typeof note?.html === "string" ? note.html : "", updated: note?.updated ?? null };
        },
        set: async (nodeId, html) => {
            if (html !== null && html !== undefined && typeof html !== "string") return { ok: false, reason: "invalid" };
            const reason = await access(nodeId);
            if (reason) return { ok: false, reason };
            await deps.save(nodeId, html ?? "");
            const after = await deps.read(nodeId);
            return { ok: true, deleted: !(typeof after?.html === "string" && after.html) };
        }
    };
}

/**
 * Dasselbe für die Notizen an Verbindungen (`api.view.asUser(id).linkNotes`, Ninjo, 24.11.2026):
 * Die Beschreibung einer Verbindung lesen alle, die eigene Notiz daran nur ihr Verfasser.
 * `deps` wie bei `notesAs`, aber `link(linkId)` statt `node` und `nodesById()`, weil eine
 * Verbindung nur sieht, wer beide Enden sieht. Gründe wie dort, `no-link` statt `no-node`.
 */
export function linkNotesAs(deps) {
    return notesAs({
        ...deps,
        node: deps.link,
        rule: async () => {
            const byId = await deps.nodesById();
            return { missing: "no-link", visible: (link, target) => canSeeLink(link, byId, target) };
        }
    });
}

// --- Chronik im Namen eines Spielers ---------------------------------------------------------

/**
 * Was ein Spieler als Art eines neuen Eintrags wählen kann: die vier aus FANGs Formular, dazu
 * `quest` für einen Eintrag zu einer Quest (FANG Premium schreibt ihn so, mit `payload.questId`).
 * `flashback` ist der Rückblick: Sein Text steht auf einer eigenen Journalseite.
 */
export const PLAYER_ENTRY_KINDS = ["encounter", "insight", "flashback", "note", "quest"];

/**
 * Darf `caller` für `target` in der Chronik schreiben? `null` heißt ja, sonst der Grund:
 * `not-gm`, `no-user`, `not-player` (für eine Spielleitung gibt es nichts zu vertreten),
 * `not-allowed` (die Welt lässt Spieler nicht schreiben, oder der Nutzer ist die Tischanzeige,
 * die in FANG selbst auch nicht schreibt).
 */
export function chronicleAccess(caller, target, settings) {
    if (!caller?.isGM) return "not-gm";
    if (!target?.id) return "no-user";
    if (target.isGM) return "not-player";
    if (settings?.playerChronicle === false || target.isMonitor) return "not-allowed";
    return null;
}

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const optString = (v) => v === undefined || v === null || typeof v === "string";

/** Ein Spieltag, wie er hereinkommen darf: mit Beschriftung, sonst `undefined` für ungültig. */
function readDate(value) {
    if (value === undefined || value === null) return null;
    if (!isPlainObject(value) || typeof value.label !== "string" || !value.label.trim()) return undefined;
    if (!optString(value.sort) || !optString(value.time)) return undefined;
    const out = { label: value.label.trim(), sort: str(value.sort), source: "manual" };
    if (value.time) out.time = str(value.time);
    if (typeof value.source === "string" && value.source) out.source = value.source;
    return out;
}

/**
 * Ein neuer Eintrag, wie ihn ein Spieler in FANG anlegen könnte, aus dem, was ein Zusatzmodul
 * für ihn schickt. Ergebnis `{ entry }` oder `{ reason, field? }`.
 *
 * `input`: `kind`, `title`, `text` (Klartext für das Protokoll), `recap` (HTML der
 * Rückblick-Seite, nur bei `flashback`), `nodeIds`, `gameDate` (`{ label, sort?, time? }`,
 * fehlt er, gilt heute), `knownSince` (`true` für „erst heute erfahren“, oder ein Spieltag),
 * `onlyFor` (Akteure), `payload` (Daten eines Zusatzmoduls, etwa ein Ort oder eine Quest),
 * `concealed` (verdeckt: nur der Spieler und die Spielleitung lesen ihn, bis er aufgedeckt wird).
 *
 * `ctx`: `nodesById`, `recapAuthor` (`{ name, nodeId }` für den Rückblick des Spielers).
 */
export function playerEntryDraft(input, target, ctx = {}) {
    if (!isPlainObject(input)) return { reason: "invalid" };
    const bad = (field) => ({ reason: "invalid", field });
    const kind = input.kind === undefined || input.kind === null ? "insight" : input.kind;
    if (!PLAYER_ENTRY_KINDS.includes(kind)) return bad("kind");
    for (const field of ["title", "text", "recap"]) if (!optString(input[field])) return bad(field);
    if (input.recap && kind !== "flashback") return bad("recap");
    if (input.nodeIds !== undefined && input.nodeIds !== null
        && (!Array.isArray(input.nodeIds) || input.nodeIds.some(id => typeof id !== "string" || !id))) return bad("nodeIds");
    if (input.onlyFor !== undefined && input.onlyFor !== null
        && (!Array.isArray(input.onlyFor) || input.onlyFor.some(a => typeof a !== "string" || !a))) return bad("onlyFor");
    if (input.payload !== undefined && input.payload !== null && !isPlainObject(input.payload)) return bad("payload");
    if (input.concealed !== undefined && input.concealed !== null && typeof input.concealed !== "boolean") return bad("concealed");
    if (kind === "quest" && typeof input.payload?.questId !== "string") return bad("payload");
    const gameDate = readDate(input.gameDate);
    if (gameDate === undefined) return bad("gameDate");
    let knownSince = null;
    if (input.knownSince === true) knownSince = true;
    else if (input.knownSince !== undefined && input.knownSince !== null && input.knownSince !== false) {
        knownSince = readDate(input.knownSince);
        if (!knownSince) return bad("knownSince");
    }

    // Nur Figuren, die der Spieler in seiner Sicht hat, dieselbe Regel wie in viewFor.
    const nodesById = ctx.nodesById ?? new Map();
    const nodeIds = [...new Set(asList(input.nodeIds))];
    for (const id of nodeIds) {
        const node = nodesById.get(id);
        if (!node) return { reason: "no-node", field: "nodeIds" };
        if (!canSeeNode(node, target)) return { reason: "not-visible", field: "nodeIds" };
    }

    const entry = {
        kind,
        title: str(input.title).trim(),
        playerText: str(input.text).trim(),
        recap: null,
        nodeIds,
        gameDate,
        knownSince,
        onlyFor: input.onlyFor ? [...new Set(input.onlyFor)] : null,
        payload: input.payload ? clone(input.payload) : null,
        concealed: input.concealed === true
    };
    if (kind === "flashback") {
        // Wie im Formular: Ein Rückblick gehört einer Figur. Er trägt deren Namen als
        // Überschrift, hängt an ihrem Knoten, und sein Text steht auf der Seite, nicht im Protokoll.
        const author = ctx.recapAuthor ?? { name: target?.name ?? "", nodeId: null };
        entry.recapBy = str(author.name);
        entry.title = "";
        entry.playerText = "";
        entry.recap = typeof input.recap === "string" ? input.recap : null;
        if (author.nodeId && nodesById.has(author.nodeId) && !entry.nodeIds.includes(author.nodeId)) entry.nodeIds.unshift(author.nodeId);
    } else if (!entry.title && !entry.playerText) {
        return { reason: "empty" };
    }
    return { entry };
}

/**
 * Chronik-Einträge im Namen eines Spielers anlegen und ändern (`api.view.asUser(id).history`),
 * mit genau den Rechten, die der Spieler in FANG selbst hätte. Wie `notesAs` ohne `game`.
 *
 * `deps`: `caller`, `target()` (der Nutzer wie in `viewFor`, dazu `isMonitor`),
 * `settings()`, `nodesById()`, `recapAuthor()`, `entry(id)` (der gespeicherte Eintrag),
 * `create(entry)` und `update(entry, { title, playerText }, recap)`, die FANGs eigenes
 * Speichern aufrufen und `{ ok, … }` liefern.
 *
 * Ein Spieler ändert nur seine eigenen Einträge, und an ihnen nur Überschrift und Text (beim
 * Rückblick dazu die Seite) und ob er verdeckt ist. Tag, Art, Sichtbarkeit und Verweise
 * bleiben, wie sie sind; so ist es auch in FANGs Formular.
 */
export function historyAs(deps) {
    const who = async () => {
        const target = await deps.target();
        return { target, reason: chronicleAccess(deps.caller, target, await deps.settings()) };
    };
    return {
        add: async (input) => {
            const { target, reason } = await who();
            if (reason) return { ok: false, reason };
            const draft = playerEntryDraft(input, target, { nodesById: await deps.nodesById(), recapAuthor: await deps.recapAuthor() });
            if (draft.reason) return { ok: false, reason: draft.reason, ...(draft.field ? { field: draft.field } : {}) };
            return deps.create(draft.entry);
        },
        update: async (entryId, patch) => {
            const { target, reason } = await who();
            if (reason) return { ok: false, reason };
            if (!isPlainObject(patch)) return { ok: false, reason: "invalid" };
            for (const field of ["title", "text", "recap"]) if (!optString(patch[field])) return { ok: false, reason: "invalid", field };
            if (patch.concealed !== undefined && patch.concealed !== null && typeof patch.concealed !== "boolean") return { ok: false, reason: "invalid", field: "concealed" };
            const entry = typeof entryId === "string" && entryId ? await deps.entry(entryId) : null;
            if (!entry) return { ok: false, reason: "no-entry" };
            if (!playerMayEditEntry(entry, target.id)) return { ok: false, reason: "not-editable" };
            if (typeof patch.recap === "string" && entry.kind !== "flashback") return { ok: false, reason: "invalid", field: "recap" };
            const next = {
                title: patch.title === undefined || patch.title === null ? str(entry.title) : patch.title.trim(),
                playerText: patch.text === undefined || patch.text === null ? str(entry.playerText) : patch.text.trim()
            };
            if (!next.title && !next.playerText) return { ok: false, reason: "empty" };
            if (typeof patch.concealed === "boolean") next.concealed = patch.concealed;
            return deps.update(entry, next, typeof patch.recap === "string" ? patch.recap : null);
        }
    };
}

// --- Die ganze Sicht -------------------------------------------------------------------------

/**
 * Alles, was ein Nutzer von FANG sieht, schon projiziert.
 *
 * `data = { graph, history, settings, notes, knownZoneIds?, canReadPage?, entryVisible? }`:
 * - `graph` der gespeicherte Graph (`nodes`, `links`, `factions`, `zones`)
 * - `history` die Einträge der Chronik (roh, wie in der Einstellung)
 * - `settings` die Welteinstellungen von FANG, die Rechte bestimmen
 * - `notes` die persönlichen Notizen **dieses** Nutzers (`{ [nodeId]: { html, updated } }`)
 * - `linkNotes` seine Notizen an Verbindungen (`{ [linkId]: { html, updated } }`)
 * - `knownZoneIds` Orte, die ein Zusatzmodul als bekannt meldet
 * - `canReadPage(pageId)` ob der Nutzer eine Rückblick-Seite lesen darf
 * - `entryVisible(entry)` ein zusätzliches Nein eines Zusatzmoduls (etwa für Quest-Einträge)
 *
 * `user = { id, name, isGM, ownedActorIds }`. `options.unknown` ist das Wort für Unbekannte.
 */
export function viewFor(data, user, options = {}) {
    const graph = data?.graph ?? {};
    const nodes = asList(graph.nodes);
    const nodesById = new Map(nodes.map(n => [n.id, n]));
    const factionsAll = asList(graph.factions);
    const factionsById = new Map(factionsAll.map(f => [f.id, f]));
    const factions = factionsAll.map(f => projectFaction(f, user)).filter(Boolean);
    const factionIds = new Set(factions.map(f => f.id));

    const zonesAll = asList(graph.zones);
    const known = knownZoneIds(zonesAll, nodes, user, data?.knownZoneIds);
    const visibleZoneIds = new Set(zonesAll.filter(z => canSeeZone(z, user, known)).map(z => z.id));
    const zones = zonesAll.filter(z => visibleZoneIds.has(z.id)).map(z => projectZone(z, user, visibleZoneIds));

    const ctx = { unknown: options.unknown ?? "Unknown", factionIds, zoneIds: visibleZoneIds, imageOf: data?.imageOf };
    const viewNodes = nodes.map(n => projectNode(n, user, ctx)).filter(Boolean);
    const links = asList(graph.links).map(l => projectLink(l, nodesById, user)).filter(Boolean);
    const relationshipTypes = projectRelationshipTypes(graph.relationshipTypes ?? data?.relationshipTypes, links, user);

    const entryCtx = { nodesById, factionsById, unknown: ctx.unknown, canReadPage: data?.canReadPage, entryVisible: data?.entryVisible, pageContent: data?.pageContent };
    const history = asList(data?.history).map(e => projectEntry(e, user, entryCtx)).filter(Boolean);

    const notes = {};
    for (const [nodeId, note] of Object.entries(data?.notes ?? {})) {
        if (!nodesById.has(nodeId) || !canSeeNode(nodesById.get(nodeId), user)) continue;
        const html = typeof note?.html === "string" ? note.html : "";
        if (html) notes[nodeId] = { html, updated: note.updated ?? null };
    }
    // Nur an Verbindungen, die der Nutzer noch sieht: Wird eine geheim, bleibt die Notiz am
    // Benutzer liegen, verrät aber nicht, dass es die Verbindung gibt.
    const linkIds = new Set(links.map(l => l.id));
    const linkNotes = {};
    for (const [linkId, note] of Object.entries(data?.linkNotes ?? {})) {
        if (!linkIds.has(linkId)) continue;
        const html = typeof note?.html === "string" ? note.html : "";
        if (html) linkNotes[linkId] = { html, updated: note.updated ?? null };
    }

    return {
        user: { id: user?.id ?? null, name: user?.name ?? "", isGM: !!user?.isGM },
        rights: rightsFor(data?.settings, user),
        nodes: viewNodes,
        links,
        relationshipTypes,
        factions,
        // Wie der Graph aussieht: die Welteinstellungen dazu (`data.display`: Tokengröße, Ring,
        // Farbe der Mitte) und die Schalter des Graphen für Fraktionslinien und Legende.
        display: { ...clone(data?.display ?? {}), showFactionLines: graph.showFactionLines !== false, showFactionLegend: graph.showFactionLegend !== false },
        // Der Spieltag, auf den ein neuer Eintrag ohne eigenes Datum fällt.
        today: data?.today ? clone(data.today) : null,
        zones,
        history,
        notes,
        linkNotes
    };
}
