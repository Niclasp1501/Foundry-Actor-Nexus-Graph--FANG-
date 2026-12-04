#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd();
const langDir = path.join(root, "lang");
const localeFiles = fs.readdirSync(langDir).filter((file) => file.endsWith(".json")).sort();

// FANG wird nur in Sprachen ausgeliefert, die jemand mit fliessender Sprachkenntnis
// geprueft hat; Foundrys Regeln fuer KI-Uebersetzungen verlangen das. Das sind
// Deutsch und Englisch. Die acht weiteren Sprachen wurden am 04.12.2026 entfernt.
// Eine Sprache kommt erst nach einer solchen Pruefung zurueck, und dann wird sie
// hier bewusst eingetragen, nicht nur als Datei abgelegt.
const EXPECTED_LOCALES = ["de", "en"];

function flattenKeys(value, prefix = "") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => {
    const next = prefix ? `${prefix}.${key}` : key;
    return flattenKeys(child, next);
  });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

const errors = [];
const warnings = [];
const locales = new Map();

for (const file of localeFiles) {
  try {
    locales.set(file, readJson(path.join(langDir, file)));
  } catch (err) {
    errors.push(`${file}: invalid JSON (${err.message})`);
  }
}

const english = locales.get("en.json");
if (!english) errors.push("Missing lang/en.json");

// Ein fehlender Schluessel ist in jeder Sprache ein Fehler. Vom 06.09. bis
// 11.09.2026 war er ausserhalb von en und de nur eine Warnung, weil Weblate
// die acht uebrigen Sprachen fuellen sollte. Es kam keine einzige Uebersetzung,
// und in der Zeit liefen 16 Luecken je Sprache auf, die niemand bemerkte.
// Wer einen Text anlegt, legt ihn in jeder Sprachdatei an.
{
  const found = localeFiles.map((file) => file.slice(0, -".json".length));
  const unexpected = found.filter((lang) => !EXPECTED_LOCALES.includes(lang));
  const absent = EXPECTED_LOCALES.filter((lang) => !found.includes(lang));
  if (unexpected.length) errors.push(`lang/: unexpected locales ${unexpected.join(", ")}; FANG ships only reviewed languages (${EXPECTED_LOCALES.join(", ")})`);
  if (absent.length) errors.push(`lang/: missing locales ${absent.join(", ")}`);
  const manifest = readJson(path.join(root, "module.json"));
  const listed = (manifest.languages ?? []).map((entry) => entry.lang).sort();
  if (listed.join(",") !== [...EXPECTED_LOCALES].sort().join(",")) {
    errors.push(`module.json: languages are ${listed.join(", ")}, expected ${EXPECTED_LOCALES.join(", ")}`);
  }
}
if (english) {
  const baseKeys = new Set(flattenKeys(english).filter(Boolean));
  for (const [file, json] of locales.entries()) {
    const keys = new Set(flattenKeys(json).filter(Boolean));
    const missing = [...baseKeys].filter((key) => !keys.has(key));
    const extra = [...keys].filter((key) => !baseKeys.has(key));
    if (missing.length) errors.push(`${file}: missing keys: ${missing.join(", ")}`);
    // Ueberzaehlige Schluessel bleiben ueberall eine Warnung: Sie deuten auf
    // eine Umbenennung, die in einer Sprache nicht nachgezogen wurde.
    if (extra.length) warnings.push(`${file}: extra keys: ${extra.join(", ")}`);
  }
}

const suspiciousPatterns = [
  /Ã[\u0080-\u00BF]/,
  /Â[\u0080-\u00BF]/,
  /Ð[\u0080-\u00BF]/,
  /Ñ[\u0080-\u00BF]/,
  /�/,
  /\w\?\w/,
  /\?\?/
];

for (const file of [...localeFiles, "README.md", "TODO.md", "DEVELOPER_GUIDE.md"]) {
  const filePath = path.join(root, file.startsWith("lang/") ? file : file);
  const resolved = fs.existsSync(filePath) ? filePath : path.join(root, "lang", file);
  if (!fs.existsSync(resolved)) continue;
  const text = fs.readFileSync(resolved, "utf8");
  if (suspiciousPatterns.some((pattern) => pattern.test(text))) {
    warnings.push(`${file}: possible mojibake/encoding artifacts detected`);
  }
}

// Braces in the stylesheets have to balance.
//
// One unclosed block swallows everything after it: the rules are still in the file, still served,
// and simply never match. A selector list edited by script is how it happened -- a line ending in
// "{" was duplicated, so one block got two opening braces, and five of those left the last four
// hundred rules inert with nothing anywhere reporting a problem.
{
  const styleDir = path.join(root, "styles");
  const sheets = fs.existsSync(styleDir)
    ? fs.readdirSync(styleDir).filter((file) => file.endsWith(".css")).sort()
    : [];
  for (const file of sheets) {
    const text = fs.readFileSync(path.join(styleDir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    let depth = 0;
    let line = 1;
    let firstExtraClose = 0;
    for (const char of text) {
      if (char === "\n") line++;
      else if (char === "{") depth++;
      else if (char === "}") {
        depth--;
        if (depth < 0 && !firstExtraClose) firstExtraClose = line;
      }
    }
    if (depth > 0) errors.push(`styles/${file}: unbalanced braces, ${depth} block(s) never closed`);
    else if (depth < 0 || firstExtraClose) errors.push(`styles/${file}: unbalanced braces, extra "}" around line ${firstExtraClose}`);
  }
}

// Parse every script the way Foundry actually loads it: as an ES module.
//
// "node --check foo.js" treats the file as a CommonJS script and waves through things a module
// parser rejects. "a ?? b || c" is one of them. It shipped, and the browser answered with a
// SyntaxError pointing at an unrelated private method thirty lines into a different class --
// which meant main.js never evaluated, so there were no hooks, no button, no FANG at all, for
// everyone. Copying to .mjs before checking is what makes this honest.
{
  const scriptDir = path.join(root, "scripts");
  const scripts = fs.existsSync(scriptDir)
    ? fs.readdirSync(scriptDir).filter((file) => /\.(js|mjs)$/.test(file)).sort()
    : [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fang-check-"));
  for (const file of scripts) {
    const asModule = path.join(tmpDir, file.replace(/\.js$/, ".mjs"));
    fs.copyFileSync(path.join(scriptDir, file), asModule);
    try {
      execFileSync(process.execPath, ["--check", asModule], { stdio: "pipe" });
    } catch (err) {
      const message = String(err.stderr || err.message).match(/SyntaxError: .*/)?.[0] ?? "parse failed";
      errors.push(`scripts/${file}: ${message}`);
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Duplicate keys in a dialog's option object.
//
// A second "render:" in the same object literal silently wins over the first, and the wiring
// in the first one never runs: no error, no warning, the dialog simply does nothing when you
// click. That shipped once, in the faction picker, and cost a beta tester an evening. JavaScript
// allows duplicate keys even in strict mode, so no parser will ever report this.
//
// The scan is deliberately narrow: it walks the option object of the calls FANG builds its
// dialogs from and only looks at keys directly inside it. Nested objects are skipped, because
// "callback" appearing once per button is correct.
{
  const scriptDir = path.join(root, "scripts");
  const files = fs.existsSync(scriptDir)
    ? fs.readdirSync(scriptDir).filter((file) => /\.(js|mjs)$/.test(file)).sort()
    : [];

  for (const file of files) {
    const text = fs.readFileSync(path.join(scriptDir, file), "utf8");
    const opener = /(_openPanelEditor|_openDialog|DialogV2\.wait)\s*\(\s*\{/g;
    let match;
    while ((match = opener.exec(text)) !== null) {
      const start = opener.lastIndex - 1;           // auf die Klammer selbst
      const seen = new Map();
      let depth = 0;
      let i = start;
      let inString = null;
      let inLineComment = false;
      let inBlockComment = false;

      for (; i < text.length; i++) {
        const c = text[i];
        const next = text[i + 1];

        if (inLineComment) { if (c === "\n") inLineComment = false; continue; }
        if (inBlockComment) { if (c === "*" && next === "/") { inBlockComment = false; i++; } continue; }
        if (inString) {
          if (c === "\\") { i++; continue; }
          // A template literal can hold ${ ... } with braces of its own; those are counted
          // by the depth below, which is why the string state is left on the closing quote only.
          if (c === inString) inString = null;
          continue;
        }
        if (c === "/" && next === "/") { inLineComment = true; i++; continue; }
        if (c === "/" && next === "*") { inBlockComment = true; i++; continue; }
        if (c === '"' || c === "'" || c === "`") { inString = c; continue; }

        if (c === "{" || c === "(" || c === "[") { depth++; continue; }
        if (c === "}" || c === ")" || c === "]") { depth--; if (depth === 0) break; continue; }

        // Only keys sitting directly inside the option object count.
        if (depth === 1 && /[A-Za-z_$]/.test(c)) {
          const rest = text.slice(i);
          const key = /^([A-Za-z_$][\w$]*)\s*:/.exec(rest);
          if (key) {
            const line = text.slice(0, i).split("\n").length;
            if (seen.has(key[1])) {
              errors.push(`scripts/${file}:${line}: duplicate option key "${key[1]}" in ${match[1]}(...) - the later one silently wins (first at line ${seen.get(key[1])})`);
            } else {
              seen.set(key[1], line);
            }
            i += key[0].length - 1;
          } else {
            // Skip the rest of the identifier so "renderFoo" is not read as "render".
            const wort = /^[\w$]+/.exec(rest);
            if (wort) i += wort[0].length - 1;
          }
        }
      }
    }
  }
}

if (warnings.length) {
  console.warn("Warnings:");
  for (const warning of warnings) console.warn(`- ${warning}`);
}

if (errors.length) {
  console.error("Errors:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`FANG validation passed (${localeFiles.length} locales, scripts parse as ES modules, stylesheets balanced).`);
