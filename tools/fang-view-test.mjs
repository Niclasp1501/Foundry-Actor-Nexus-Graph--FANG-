/**
 * Spoiler test for what a user sees of FANG (fang-view.mjs).
 * Run: node tools/fang-view-test.mjs
 *
 * The fixture marks every secret with GEHEIM-<n>. For each player the whole view is turned
 * into JSON and searched for marks; a mark may appear only where the fixture's `allowed`
 * list says so. It has to pass before any program, a companion app or an add-on, reads FANG
 * on behalf of a player.
 */
import fs from "node:fs";
import * as v from "../scripts/fang-view.mjs";

let failed = 0;
let passed = 0;
const ok = (cond, msg) => {
    if (cond) { passed++; console.log(`  OK    ${msg}`); }
    else { failed++; console.log(`  FAIL  ${msg}`); }
};
const section = (title) => console.log(`\n--- ${title} ---`);

const fixture = JSON.parse(fs.readFileSync(new URL("./fang-view-fixture.json", import.meta.url), "utf8"));
const dataFor = (user) => ({
    graph: fixture.graph,
    history: fixture.history,
    settings: fixture.settings,
    notes: fixture.notes[user.id] ?? {},
    linkNotes: fixture.linkNotes?.[user.id] ?? {},
    canReadPage: (id) => (fixture.readablePages[user.id] ?? []).includes(id),
    pageContent: (id) => fixture.pages?.[id] ?? "",
    imageOf: (node) => node.img || `tokens/${node.actorId || node.id}.webp`,
    today: { label: "5. Eleasis 1492 DR", sort: "1492-11-05", time: "09:00" },
    display: { tokenSize: 60, nodeRing: true, nodeRingColor: "#7a7a7a", nodeRingWidth: 3, centerNodeColor: "#d4af37" }
});
const marksIn = (value) => [...new Set(JSON.stringify(value).match(/GEHEIM-\d+/g) ?? [])].sort();

// --- 1. Marken-Suche ---
section("1. Marken: jeder Spieler sieht nur, was für ihn freigegeben ist");
for (const key of ["A", "B"]) {
    const user = fixture.users[key];
    const view = v.viewFor(dataFor(user), user, { unknown: "Unknown" });
    const found = marksIn(view);
    const allowed = fixture.allowed[key];
    const leaked = found.filter(m => !allowed.includes(m));
    const missing = allowed.filter(m => !found.includes(m));
    ok(!leaked.length, `${key}: keine fremden Geheimnisse${leaked.length ? " (gefunden: " + leaked.join(", ") + ")" : ""}`);
    ok(!missing.length, `${key}: alles Eigene da${missing.length ? " (fehlt: " + missing.join(", ") + ")" : ""}`);
}
{
    const gm = fixture.users.GM;
    const all = marksIn({ graph: fixture.graph, history: fixture.history });
    const view = v.viewFor({ ...dataFor(gm), notes: {} }, gm);
    const found = marksIn(view);
    ok(all.every(m => found.includes(m)), "Spielleitung sieht alle Geheimnisse aus Graph und Chronik");
}

// --- 2. Einzelregeln ---
const A = fixture.users.A, B = fixture.users.B;
const viewA = v.viewFor(dataFor(A), A);
const viewB = v.viewFor(dataFor(B), B);

section("2. Figuren");
const hidden = viewA.nodes.find(n => n.id === "nHidden");
ok(hidden && hidden.name === "Hooded Stranger" && hidden.hidden === true, "verdeckte Figur mit Deckname");
ok(hidden && !("actorId" in hidden) && !("img" in hidden) && !("lore" in hidden) && !("role" in hidden), "verdeckte Figur ohne Akteur, Bild, Beschreibung, Rolle");
ok(hidden && hidden.playerNotes === "Wears a grey hood.", "verdeckte Figur behält die Spielernotiz");
ok(hidden && hidden.quests.length === 0, "showHiddenQuestsToPlayers: false hält Quests zurück");
ok(!viewA.nodes.some(n => n.id === "nGmOnly"), "gmOnly-Figur fehlt");
const asha = viewA.nodes.find(n => n.id === "nA");
ok(asha && asha.quests.length === 1 && asha.quests[0].name === "Open quest", "nur freigegebene Quests am Knoten");
ok(asha && !("journalUuid" in asha), "GM-Journal am Knoten fehlt");
const bram = viewB.nodes.find(n => n.id === "nB");
ok(bram && bram.factionIds.join() === "fOpen", "unsichtbare Fraktion fehlt an der Figur");

section("3. Verbindungen und Fraktionen");
ok(viewA.links.map(l => l.id).sort().join() === "lOpen,lToHidden", "nur offene Verbindungen zwischen sichtbaren Figuren");
ok(viewA.links.find(l => l.id === "lOpen")?.info === "Since the shipwreck.", "Hinweis einer offenen Verbindung bleibt");
ok(viewA.factions.map(f => f.id).join() === "fOpen", "Fraktion mit playerVisible: false fehlt");

section("4. Orte");
const zonesA = new Map(viewA.zones.map(z => [z.id, z]));
const zonesB = new Map(viewB.zones.map(z => [z.id, z]));
ok(zonesA.has("zOpen") && !zonesA.has("zUnknown") && !zonesA.has("zGmOnly"), "offen ja, unbekannt und gmOnly nein");
ok(zonesA.get("zAlias")?.name === "Old Ruins" && !("description" in zonesA.get("zAlias")) && !("img" in zonesA.get("zAlias")), "verdeckter Ort nur mit Deckname");
ok(zonesA.has("zRoom") && zonesA.get("zRoom").parentId === null && !zonesA.has("zHouse"), "bekannter Raum ohne das unbekannte Haus");
ok(zonesB.has("zMine") && !zonesA.has("zMine"), "selbst angelegter Ort nur für den Ersteller");
ok(viewA.nodes.find(n => n.id === "nA")?.zoneId === "zRoom", "Figur steht im sichtbaren Raum");

section("5. Chronik");
const idsA = viewA.history.map(e => e.id), idsB = viewB.history.map(e => e.id);
ok(!idsA.includes("hGm") && !idsA.includes("hGmOnlyNode"), "gm-Eintrag und Eintrag nur zu gmOnly-Figur fehlen");
ok(idsA.includes("hQuestA") && !idsB.includes("hQuestA"), "Abschluss der persönlichen Quest nur für A (Lücke 3)");
ok(viewA.history.every(e => !("gmText" in e)), "kein gmText im Objekt (Lücke 2)");
ok(viewA.history.every(e => Object.keys(e.payload).length === 0), "payload leer, bis ein Zusatzmodul Felder freigibt");
const byA = viewA.history.find(e => e.id === "hByA"), byAforB = viewB.history.find(e => e.id === "hByA");
ok(byA?.mine === true && byA.canEdit === true && byA.authorUserId === "userA", "eigener Eintrag: mine, änderbar, mit eigener Kennung");
ok(byAforB && byAforB.mine === false && !("authorUserId" in byAforB), "fremder Eintrag ohne Kennung des Autors");
const travel = viewA.history.find(e => e.id === "hTravelHidden");
ok(travel?.refs.find(r => r.id === "nHidden")?.label === "Hooded Stranger", "Verweis auf verdeckte Figur mit Deckname");
ok(viewA.history.find(e => e.id === "hRecapA")?.recapPageId === "pageGEHEIM-19", "Rückblick-Seite für A mit Leserecht");
ok(viewB.history.find(e => e.id === "hRecapA")?.recapPageId === null, "Rückblick-Seite für B ohne Leserecht nicht");
ok(!viewA.history.find(e => e.id === "hSecretFaction")?.refs.some(r => r.type === "faction"), "Verweis auf unsichtbare Fraktion fehlt");
{
    const veto = v.viewFor({ ...dataFor(A), entryVisible: (e) => e.id !== "hByA" }, A);
    ok(!veto.history.some(e => e.id === "hByA"), "Zusatzmodul kann einen Eintrag verbergen");
}

section("6. Notizen");
ok(Object.keys(viewA.notes).join() === "nB", "nur eigene Notizen, nicht zu unsichtbaren Figuren");
ok(!JSON.stringify(viewB.notes).includes("GEHEIM-22"), "B liest A's Notiz nicht");
ok(Object.keys(viewA.linkNotes).join() === "lOpen" && viewA.linkNotes.lOpen.updated === 5, "Notiz an einer Verbindung, nur an einer sichtbaren");
ok(!JSON.stringify(viewB.linkNotes).includes("GEHEIM-32") && viewB.linkNotes.lOpen?.html.includes("GEHEIM-34"), "an derselben Verbindung hat jeder seine eigene");
ok(viewA.links.find(l => l.id === "lOpen")?.info === "Since the shipwreck.", "die Beschreibung der Verbindung bleibt für alle");

section("7. Rechte und Urheberschaft");
ok(JSON.stringify(viewA.rights) === JSON.stringify({ graph: true, places: false, chronicle: true, notes: true }), "Rechte nach Einstellungen");
ok(v.rightsFor({}, { isGM: false }).graph === false && v.rightsFor({}, { isGM: false }).chronicle === true, "Vorgaben: Graph aus, Chronik an");
const entryByA = fixture.history.find(e => e.id === "hByA");
ok(v.playerMayEditEntry(entryByA, "userA"), "A ändert den eigenen Eintrag");
ok(!v.playerMayEditEntry(entryByA, "userB"), "B ändert A's Eintrag nicht (Lücke 9)");
ok(!v.playerMayEditEntry({ ...entryByA, editableByPlayers: false }, "userA"), "gesperrter Eintrag bleibt gesperrt");
ok(!v.playerMayEditEntry({ ...entryByA, visibility: "gm" }, "userA"), "gm-Eintrag ändert kein Spieler");
ok(!v.playerMayEditEntry(fixture.history.find(e => e.id === "hTravelHidden"), "userA"), "Eintrag ohne Autor ändert kein Spieler");
ok(v.entryAudienceAllows({ onlyFor: ["charA"] }, A) && v.entryAudienceAllows({ onlyFor: ["Actor.charA"] }, A), "onlyFor mit Kennung und mit Actor.-Präfix");
ok(!v.entryAudienceAllows({ onlyFor: ["Actor.charA"] }, B) && v.entryAudienceAllows({ onlyFor: ["Actor.charA"] }, fixture.users.GM), "onlyFor: B nein, Spielleitung ja");

section("8. Notizen im Namen eines Nutzers (view.asUser)");
{
    const byId = new Map(fixture.graph.nodes.map(n => [n.id, n]));
    // Ein nachgebauter Speicher: save bereinigt nicht (das tut Foundry), leer löscht wie FANG.
    const make = (caller, target) => {
        const store = { nB: { html: "<p>alt</p>", updated: 1 } };
        const saved = [];
        const notes = v.notesAs({
            caller,
            target: async () => target,
            node: async (id) => byId.get(id) ?? null,
            read: async (id) => store[id] ?? null,
            save: async (id, html) => { saved.push([id, html]); if (v.isEmptyNote(html)) delete store[id]; else store[id] = { html, updated: 2 }; }
        });
        return { notes, store, saved };
    };
    const gm = { id: "userGM", isGM: true };

    let t = make(gm, A);
    let r = await t.notes.set("nA", "<p>neu</p>");
    ok(r.ok === true && r.deleted === false && t.store.nA?.html === "<p>neu</p>", "Spielleitung schreibt A's Notiz zu einer sichtbaren Figur");
    r = await t.notes.get("nA");
    ok(r.ok === true && r.html === "<p>neu</p>" && r.updated === 2, "und liest sie zurück");
    r = await t.notes.set("nHidden", "<p>Fremder</p>");
    ok(r.ok === true, "Notiz zu einer verdeckten Figur geht, wie im Fenster");
    r = await t.notes.set("nB", "<p> &nbsp;</p>");
    ok(r.ok === true && r.deleted === true && !t.store.nB, "leerer Inhalt löscht die Notiz");
    r = await t.notes.get("nB");
    ok(r.ok === true && r.html === "" && r.updated === null, "gelöschte Notiz liest sich leer");

    r = await t.notes.set("nGmOnly", "<p>x</p>");
    ok(r.ok === false && r.reason === "not-visible", "nicht zu einer gmOnly-Figur (gleiche Regel wie viewFor)");
    ok(!t.saved.some(([id]) => id === "nGmOnly"), "dabei wird nichts gespeichert");
    r = await t.notes.get("nGmOnly");
    ok(r.ok === false && r.reason === "not-visible", "und auch nicht gelesen");
    r = await t.notes.set("gibtEsNicht", "<p>x</p>");
    ok(r.ok === false && r.reason === "no-node", "unbekannte Figur");
    r = await t.notes.set("nA", 42);
    ok(r.ok === false && r.reason === "invalid", "Inhalt muss Text sein");

    t = make({ id: "userB", isGM: false }, A);
    r = await t.notes.set("nA", "<p>von B</p>");
    ok(r.ok === false && r.reason === "not-gm" && !t.saved.length, "ein Spieler schreibt nicht für einen anderen");
    t = make({ id: "userA", isGM: false }, A);
    r = await t.notes.set("nA", "<p>selbst</p>");
    ok(r.ok === true, "für sich selbst schon");
    t = make(gm, null);
    r = await t.notes.get("nA");
    ok(r.ok === false && r.reason === "no-user", "unbekannter Nutzer");

    ok(v.isEmptyNote("<p><br></p>") && v.isEmptyNote("") && !v.isEmptyNote("<p>x</p>"), "leer: kein sichtbarer Text");
    ok(!v.isEmptyNote('<p><img src="a.webp"></p>') && !v.isEmptyNote("<p>@UUID[Actor.x]</p>"), "ein Bild oder ein Verweis allein ist nicht leer");
}

{
    // Notizen an Verbindungen im Namen eines Nutzers (view.asUser.linkNotes)
    const byId = new Map(fixture.graph.nodes.map(n => [n.id, n]));
    const linkById = new Map(fixture.graph.links.map(l => [l.id, l]));
    const store = {};
    const saved = [];
    const make = (caller, target) => v.linkNotesAs({
        caller,
        target: async () => target,
        link: async (id) => linkById.get(id) ?? null,
        nodesById: async () => byId,
        read: async (id) => store[id] ?? null,
        save: async (id, html) => { saved.push(id); if (v.isEmptyNote(html)) delete store[id]; else store[id] = { html, updated: 3 }; }
    });
    const gm = { id: "userGM", isGM: true };
    let r = await make(gm, A).set("lOpen", "<p>Bram zahlt</p>");
    ok(r.ok === true && store.lOpen?.html === "<p>Bram zahlt</p>", "Spielleitung schreibt A's Notiz an einer sichtbaren Verbindung");
    r = await make(gm, A).get("lOpen");
    ok(r.ok === true && r.html === "<p>Bram zahlt</p>" && r.updated === 3, "und liest sie zurück");
    r = await make(gm, A).set("lToHidden", "<p>Angst</p>");
    ok(r.ok === true, "an einer Verbindung zu einer verdeckten Figur geht, wie im Fenster");
    r = await make(gm, A).set("lGmOnly", "<p>x</p>");
    ok(r.ok === false && r.reason === "not-visible" && !saved.includes("lGmOnly"), "nicht an einer gmOnly-Verbindung");
    r = await make(gm, B).set("lToGmOnly", "<p>x</p>");
    ok(r.ok === false && r.reason === "not-visible", "nicht an einer Verbindung zu einer gmOnly-Figur");
    r = await make(gm, A).get("gibtEsNicht");
    ok(r.ok === false && r.reason === "no-link", "unbekannte Verbindung");
    r = await make({ id: "userB", isGM: false }, A).set("lOpen", "<p>von B</p>");
    ok(r.ok === false && r.reason === "not-gm", "ein Spieler schreibt nicht für einen anderen");
    r = await make(gm, A).set("lOpen", "<p><br></p>");
    ok(r.ok === true && r.deleted === true && !store.lOpen, "leerer Inhalt löscht sie");
}

section("9. Graph wie in FANG: Lage, Beziehungsarten, Schalter");
{
    ok(viewA.factions.find(f => f.id === "fOpen")?.x === 120 && viewA.factions.find(f => f.id === "fOpen")?.y === 80, "Fraktion trägt ihre Lage im Graphen");
    ok(v.projectNode({ id: "n", x: 5, y: 6 }, A)?.x === 5 && v.projectNode({ id: "n", x: 5, y: 6, hidden: true }, A)?.y === 6, "Figur trägt ihre Lage, auch verdeckt");
    const open = viewA.links.find(l => l.id === "lOpen");
    ok(open?.label === "travels with" && open.directional === true && open.source === "nA" && open.target === "nB" && open.relationshipType === "ally", "Verbindung mit Beschriftung, Richtung und Art");
    ok(viewA.relationshipTypes.length === 1 && viewA.relationshipTypes[0].id === "ally" && viewA.relationshipTypes[0].color === "#2f9e44", "Spieler bekommt nur die Arten seiner Verbindungen");
    ok(!JSON.stringify(viewA.relationshipTypes).includes("GEHEIM"), "die Art einer geheimen Verbindung bleibt weg");
    const viewGM = v.viewFor(dataFor(fixture.users.GM), fixture.users.GM);
    ok(viewGM.relationshipTypes.length === 2, "Spielleitung bekommt alle Arten");
    ok(viewA.display.showFactionLines === false && viewA.display.showFactionLegend === true, "Schalter für Fraktionslinien und Legende");
    const zone = (id) => viewA.zones.find(z => z.id === id);
    ok(viewA.zones.every(z => "parentId" in z), "jeder Ort sagt, worin er liegt (Unterorte)");
    ok(!viewA.zones.some(z => z.parentId && !zone(z.parentId)), "kein Verweis auf einen unbekannten Oberort");
}

section("10. Chronik im Namen eines Spielers (view.asUser.history)");
{
    const byId = new Map(fixture.graph.nodes.map(n => [n.id, n]));
    const gm = { id: "userGM", isGM: true };
    const make = ({ caller = gm, target = A, settings = { playerChronicle: true }, entries = [], author = { name: "Aria", nodeId: "nA" } } = {}) => {
        const created = [], updated = [];
        const store = new Map(entries.map(e => [e.id, e]));
        const history = v.historyAs({
            caller,
            target: async () => target,
            settings: async () => settings,
            nodesById: async () => byId,
            recapAuthor: async () => author,
            entry: async (id) => store.get(id) ?? null,
            create: async (draft) => { created.push(draft); return { ok: true, id: "neu", recapPageId: draft.kind === "flashback" ? "p1" : null }; },
            update: async (entry, next, recap) => { updated.push([entry.id, next, recap]); return { ok: true, id: entry.id, recapPageId: null }; }
        });
        return { history, created, updated };
    };

    let t = make();
    let r = await t.history.add({ title: "Am Hafen", text: "Wir trafen B.", nodeIds: ["nA", "nB"] });
    ok(r.ok === true && r.id === "neu", "Spielleitung legt einen Eintrag für A an");
    const d = t.created[0];
    ok(d.kind === "insight" && d.title === "Am Hafen" && d.playerText === "Wir trafen B." && d.nodeIds.join() === "nA,nB", "Art, Überschrift, Text und Figuren kommen an");
    ok(d.gameDate === null && d.knownSince === null, "ohne Tag: heute (FANG setzt ihn nach dem Hook)");
    ok(!("visibility" in d) && !("gmText" in d) && !("authorUserId" in d), "Sichtbarkeit, GM-Text und Verfasser setzt nicht der Aufrufer");

    r = await t.history.add({ kind: "encounter", title: "x", gameDate: { label: "3. Eleasis 1492 DR", sort: "1492-11-03", time: "18:30" }, knownSince: true });
    ok(r.ok && t.created[1].gameDate.label === "3. Eleasis 1492 DR" && t.created[1].gameDate.time === "18:30" && t.created[1].knownSince === true, "abweichender Spieltag und „erst heute erfahren“");

    r = await t.history.add({ kind: "flashback", recap: "<p>Was am Abend geschah.</p>" });
    const rb = t.created[2];
    ok(r.ok && rb.kind === "flashback" && rb.recapBy === "Aria" && rb.recap === "<p>Was am Abend geschah.</p>" && rb.playerText === "" && rb.nodeIds[0] === "nA", "Rückblick: gehört der Figur, Text auf der Seite, am Knoten der Figur");
    ok(r.recapPageId === "p1", "Rückblick meldet seine Seite");

    r = await t.history.add({ kind: "quest", title: "Auftrag", payload: { questId: "q1" } });
    ok(r.ok && t.created[3].payload.questId === "q1", "Quest-Eintrag trägt seine Quest (Premium prüft sie über den Hook)");
    r = await t.history.add({ kind: "quest", title: "Auftrag" });
    ok(!r.ok && r.reason === "invalid" && r.field === "payload", "Quest-Eintrag ohne Quest geht nicht");

    const before = t.created.length;
    r = await t.history.add({ title: "x", nodeIds: ["nGmOnly"] });
    ok(!r.ok && r.reason === "not-visible" && r.field === "nodeIds", "nicht zu einer Figur, die A nicht kennt");
    r = await t.history.add({ title: "x", nodeIds: ["gibtEsNicht"] });
    ok(!r.ok && r.reason === "no-node", "unbekannte Figur");
    r = await t.history.add({ title: "x", nodeIds: ["nHidden"] });
    ok(r.ok, "zu einer verdeckten Figur schon, wie im Formular");
    r = await t.history.add({ text: "   " });
    ok(!r.ok && r.reason === "empty", "leerer Eintrag");
    r = await t.history.add({ kind: "faction", title: "x" });
    ok(!r.ok && r.reason === "invalid" && r.field === "kind", "nur Arten, die ein Spieler wählen kann");
    r = await t.history.add({ title: "x", gameDate: { sort: "1" } });
    ok(!r.ok && r.field === "gameDate", "Spieltag braucht eine Beschriftung");
    r = await t.history.add({ title: "x", recap: "<p>y</p>" });
    ok(!r.ok && r.field === "recap", "Seitentext nur beim Rückblick");
    r = await t.history.add("Text");
    ok(!r.ok && r.reason === "invalid", "kein Objekt");
    ok(t.created.length === before + 1, "bei einem Nein wird nichts angelegt");

    r = await make({ caller: { id: "userB", isGM: false } }).history.add({ title: "x" });
    ok(!r.ok && r.reason === "not-gm", "ein Spieler schreibt nicht für einen anderen");
    r = await make({ target: null }).history.add({ title: "x" });
    ok(!r.ok && r.reason === "no-user", "unbekannter Nutzer");
    r = await make({ target: fixture.users.GM }).history.add({ title: "x" });
    ok(!r.ok && r.reason === "not-player", "nicht im Namen einer Spielleitung");
    r = await make({ settings: { playerChronicle: false } }).history.add({ title: "x" });
    ok(!r.ok && r.reason === "not-allowed", "Welt erlaubt keine Spielereinträge");
    r = await make({ target: { ...A, isMonitor: true } }).history.add({ title: "x" });
    ok(!r.ok && r.reason === "not-allowed", "die Tischanzeige schreibt nicht");

    const own = { id: "e1", kind: "insight", visibility: "players", editableByPlayers: true, authorUserId: "userA", title: "Alt", playerText: "alter Text" };
    const foreign = { ...own, id: "e2", authorUserId: "userB" };
    const locked = { ...own, id: "e3", editableByPlayers: false };
    const gmEntry = { ...own, id: "e4", visibility: "gm" };
    const recap = { ...own, id: "e5", kind: "flashback", title: "Recap by Aria", playerText: "" };
    t = make({ entries: [own, foreign, locked, gmEntry, recap] });
    r = await t.history.update("e1", { text: "neuer Text" });
    ok(r.ok && t.updated[0][1].title === "Alt" && t.updated[0][1].playerText === "neuer Text", "eigener Eintrag: Text geändert, Überschrift bleibt");
    r = await t.history.update("e2", { text: "x" });
    ok(!r.ok && r.reason === "not-editable", "fremder Eintrag nicht");
    r = await t.history.update("e3", { text: "x" });
    ok(!r.ok && r.reason === "not-editable", "gesperrter Eintrag nicht");
    r = await t.history.update("e4", { text: "x" });
    ok(!r.ok && r.reason === "not-editable", "Eintrag der Spielleitung nicht");
    r = await t.history.update("weg", { text: "x" });
    ok(!r.ok && r.reason === "no-entry", "unbekannter Eintrag");
    r = await t.history.update("e1", { title: "", text: "" });
    ok(!r.ok && r.reason === "empty", "nicht leer machen");
    r = await t.history.update("e5", { recap: "<p>neu</p>" });
    ok(r.ok && t.updated.at(-1)[2] === "<p>neu</p>" && t.updated.at(-1)[1].title === "Recap by Aria", "Rückblick: Seite neu, Überschrift bleibt");
    r = await t.history.update("e1", { recap: "<p>x</p>" });
    ok(!r.ok && r.field === "recap", "Seite nur beim Rückblick");
    ok(t.updated.length === 2, "bei einem Nein wird nichts geändert");
}

section("11. Verdeckte Einträge");
{
    const own = viewA.history.find(e => e.id === "hConcealedA");
    ok(own && own.concealed === true && own.mine === true && own.canEdit === true, "Verfasser sieht seinen verdeckten Rückblick, als verdeckt markiert");
    ok(own?.recapPageId === "pageGEHEIM-30", "und kommt an seine Seite");
    ok(!viewB.history.some(e => e.id === "hConcealedA"), "ein anderer Spieler bekommt ihn nicht, obwohl er die Figuren sieht");
    ok(!JSON.stringify(viewB).includes("Concealed") && viewB.history.length === v.viewFor(dataFor(B), B).history.length, "auch keinen Platzhalter");
    const gmView = v.viewFor(dataFor(fixture.users.GM), fixture.users.GM);
    ok(gmView.history.some(e => e.id === "hConcealedA" && e.concealed === true), "die Spielleitung sieht ihn");
    const revealed = { ...fixture.history.find(e => e.id === "hConcealedA"), concealed: false };
    ok(v.canSeeEntry(revealed, B, new Map(fixture.graph.nodes.map(n => [n.id, n]))), "aufgedeckt sieht ihn jeder, der die Chronik sieht");
    ok(v.entryConcealAllows({ concealed: true, authorUserId: null }, A) === false, "ohne Verfasser: nur die Spielleitung");

    const byId = new Map(fixture.graph.nodes.map(n => [n.id, n]));
    const created = [], updated = [];
    const entry = { id: "e1", kind: "flashback", visibility: "players", editableByPlayers: true, authorUserId: "userA", title: "Recap by Aria", playerText: "", concealed: true };
    const h = v.historyAs({
        caller: { id: "userGM", isGM: true }, target: async () => A, settings: async () => ({ playerChronicle: true }),
        nodesById: async () => byId, recapAuthor: async () => ({ name: "Aria", nodeId: "nA" }),
        entry: async (id) => (id === "e1" ? entry : null),
        create: async (d) => { created.push(d); return { ok: true, id: "neu" }; },
        update: async (e, next) => { updated.push(next); return { ok: true, id: e.id }; }
    });
    let r = await h.add({ kind: "flashback", recap: "<p>x</p>", concealed: true, gameDate: { label: "1. Eleasis 1492 DR" } });
    ok(r.ok && created[0].concealed === true && created[0].gameDate.label === "1. Eleasis 1492 DR", "API: verdeckter Rückblick an einem früheren Tag");
    r = await h.add({ title: "x" });
    ok(r.ok && created[1].concealed === false, "ohne Angabe nicht verdeckt");
    r = await h.add({ title: "x", concealed: "ja" });
    ok(!r.ok && r.field === "concealed", "verdeckt ist ein Wahrheitswert");
    r = await h.update("e1", { concealed: false });
    ok(r.ok && updated[0].concealed === false && updated[0].title === "Recap by Aria", "der Verfasser deckt auf, sonst bleibt alles");
}

section("12. Bild, Rückblick-Seite, heute, Darstellung");
{
    ok(viewA.nodes.find(n => n.id === "nA")?.imageSrc === "tokens/asha.webp", "sichtbare Figur trägt ihr aufgelöstes Bild");
    ok(viewA.nodes.find(n => n.id === "nHidden")?.imageSrc === null, "verdeckte Figur hat kein Bild");
    const recap = viewA.history.find(e => e.id === "hRecapA");
    ok(recap?.recapHtml === "<p>GEHEIM-31 what Asha wrote on her page</p>", "Text der Rückblick-Seite, wo der Nutzer sie lesen darf");
    const recapB = viewB.history.find(e => e.id === "hRecapA");
    ok(recapB && !("recapHtml" in recapB) && recapB.hasRecap === true, "sonst nur, dass es eine Seite gibt");
    ok(viewA.today?.label === "5. Eleasis 1492 DR" && viewA.today.sort === "1492-11-05", "der heutige Spieltag");
    ok(viewA.display.tokenSize === 60 && viewA.display.centerNodeColor === "#d4af37" && viewA.display.showFactionLines === false, "Darstellung: Einstellungen und Schalter");
    ok(v.rightsFor(fixture.settings, { ...A, isMonitor: true }).chronicle === false && viewA.rights.chronicle === true, "die Tischanzeige darf keine Chronik schreiben");
    ok(v.projectNode({ id: "i", shape: "square" }, A)?.shape === "square", "Form eines Gegenstands");
    ok(v.projectLink({ id: "l", source: "nA", target: "nB", itemRel: "owns" }, new Map(fixture.graph.nodes.map(n => [n.id, n])), A)?.itemRel === "owns", "Besitz an einer Verbindung");
}

// --- Bearbeitungsdialog: verdeckte Fraktionen ---
section("Bearbeitungsdialog: verdeckte Fraktionen bleiben verdeckt und unverändert");
{
    const spieler = { id: "uP", isGM: false };
    const sl = { id: "uGM", isGM: true };
    const fraktionen = new Map([
        ["fBru", { id: "fBru", name: "GEHEIM-Bruderschaft", playerVisible: false }],
        ["fThay", { id: "fThay", name: "GEHEIM-Thay", playerVisible: false }],
        ["fHafen", { id: "fHafen", name: "Hafenwache", playerVisible: true }],
        ["fGilde", { id: "fGilde", name: "Gilde", playerVisible: true }]
    ]);
    ok(v.editableFactionIds(["fBru"], fraktionen, spieler).length === 0, "eine Figur nur in einer verdeckten Fraktion: dem Spieler wird keine angeboten");
    ok(JSON.stringify(v.editableFactionIds(["fBru", "fHafen"], fraktionen, spieler)) === '["fHafen"]', "gemischt: nur die sichtbare");
    ok(JSON.stringify(v.editableFactionIds(["fBru", "fHafen"], fraktionen, sl)) === '["fBru","fHafen"]', "die Spielleitung sieht alle");
    ok(JSON.stringify(v.mergeFactionChoice(["fBru"], [], fraktionen, spieler)) === '["fBru"]', "Speichern ohne Wahl: die verdeckte Hauptfraktion bleibt");
    ok(JSON.stringify(v.mergeFactionChoice(["fBru"], ["fHafen"], fraktionen, spieler)) === '["fBru","fHafen"]', "eine sichtbare dazu: die verdeckte bleibt Hauptfraktion");
    ok(JSON.stringify(v.mergeFactionChoice(["fBru", "fHafen", "fThay"], ["fGilde", "fHafen"], fraktionen, spieler)) === '["fBru","fGilde","fHafen","fThay"]', "verdeckte Hauptfraktion vorn, weitere verdeckte hinten");
    ok(JSON.stringify(v.mergeFactionChoice(["fHafen", "fBru"], ["fGilde", "fHafen"], fraktionen, spieler)) === '["fGilde","fHafen","fBru"]', "sichtbare Hauptfraktion: der Stern des Spielers zählt");
    ok(JSON.stringify(v.mergeFactionChoice(["fHafen", "fBru"], [], fraktionen, spieler)) === '["fBru"]', "der Spieler nimmt die sichtbare heraus, die verdeckte bleibt");
    ok(JSON.stringify(v.mergeFactionChoice(["fBru"], ["fThay"], fraktionen, spieler)) === '["fBru"]', "eine verdeckte, die nie angeboten wurde, kann der Spieler nicht dazuwählen");
    ok(JSON.stringify(v.mergeFactionChoice(["fBru", "fHafen"], ["fHafen"], fraktionen, sl)) === '["fHafen"]', "die Spielleitung darf auch eine verdeckte abwählen");
    ok(JSON.stringify(v.mergeFactionChoice(["fWeg", "fHafen"], ["fHafen"], fraktionen, spieler)) === '["fHafen"]', "eine gelöschte Fraktion fällt weg wie bisher");
}

// --- Verborgene Verbindungen und Beziehungsarten (Prüfung vom 11.12.2026) ---
section("Verbindungen mit hidden und die Arten im Bearbeitungsdialog");
{
    const spieler = { id: "uP", isGM: false };
    const sl = { id: "uGM", isGM: true };
    const knoten = new Map([["a", { id: "a" }], ["b", { id: "b" }]]);
    ok(!v.canSeeLink({ source: "a", target: "b", hidden: true }, knoten, spieler), "eine Verbindung mit hidden sieht kein Spieler");
    ok(v.canSeeLink({ source: "a", target: "b", hidden: true }, knoten, sl), "die Spielleitung sieht sie");
    ok(v.projectLink({ source: "a", target: "b", hidden: true, label: "GEHEIM-L" }, knoten, spieler) === null, "auch view.forUser lässt sie weg");
    ok(v.isLinkGmOnly({ gmOnly: true }) && v.isLinkGmOnly({ hidden: true }) && !v.isLinkGmOnly({}), "gmOnly und hidden zählen beide als nur SL");
    const arten = [{ id: "ally", label: "Verbündet" }, { id: "verrat", label: "Verrat" }, { id: "schuld", label: "Schuld" }];
    const ids = (liste) => liste.map(t => t.id).join();
    ok(ids(v.editableRelationshipTypes(arten, [], ["ally"], "", spieler)) === "ally", "ein Spieler wählt aus den Standardarten");
    ok(ids(v.editableRelationshipTypes(arten, [{ relationshipType: "schuld" }], ["ally"], "", spieler)) === "ally,schuld", "dazu Arten, die er an sichtbaren Verbindungen schon sieht");
    ok(ids(v.editableRelationshipTypes(arten, [], ["ally"], "verrat", spieler)) === "ally,verrat", "und die aktuelle der Verbindung");
    ok(ids(v.editableRelationshipTypes(arten, [], ["ally"], "", sl)) === "ally,verrat,schuld", "die Spielleitung wählt aus allen");
}

console.log(`\n${failed ? "=== FEHLER ===" : "=== ALLE TESTS BESTANDEN ==="}  (${passed} ok, ${failed} fail)`);
process.exit(failed ? 1 : 0);
