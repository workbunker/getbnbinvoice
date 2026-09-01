#!/usr/bin/env node
// Builds the distributable ZIP, refusing to produce one that is already broken.
//
// The checks exist because the failure they prevent is invisible: a manifest
// referencing a file that was renamed, or a popup loading a script that is not
// in the package, produces an extension that installs fine and then does
// nothing. By the time someone notices, it is on three colleagues' machines.
//
//   npm run package            build after running the tests
//   npm run package -- --skip-tests   build without them (use sparingly)

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT = path.join(ROOT, "extension");
const DIST = path.join(ROOT, "dist");

const problems = [];
const fail = (message) => problems.push(message);

function readManifest() {
  const file = path.join(EXT, "manifest.json");
  if (!fs.existsSync(file)) {
    fail("extension/manifest.json is missing");
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    fail(`extension/manifest.json is not valid JSON: ${err.message}`);
    return null;
  }
}

function requireFile(relative, why) {
  if (!relative) return;
  if (!fs.existsSync(path.join(EXT, relative))) {
    fail(`${why} refers to extension/${relative}, which does not exist`);
  }
}

function checkManifest(manifest) {
  for (const field of ["name", "version", "manifest_version"]) {
    if (!manifest[field]) fail(`manifest.json has no "${field}"`);
  }
  if (manifest.manifest_version !== 3) {
    fail(`manifest_version is ${manifest.manifest_version}; the Chrome Web Store requires 3`);
  }
  if (manifest.version && !/^\d+(\.\d+){0,3}$/.test(manifest.version)) {
    fail(`version "${manifest.version}" is not a valid extension version`);
  }

  requireFile(manifest.background?.service_worker, "background.service_worker");
  requireFile(manifest.action?.default_popup, "action.default_popup");

  for (const size of Object.keys(manifest.icons || {})) {
    requireFile(manifest.icons[size], `icons.${size}`);
  }
  for (const script of manifest.content_scripts || []) {
    for (const file of script.js || []) requireFile(file, "content_scripts.js");
    if (!script.matches?.length) fail("a content_scripts entry has no matches");
  }
  if (!manifest.host_permissions?.length) {
    fail("manifest.json declares no host_permissions");
  }
}

// A script the popup loads but that never ships is the classic packaging bug:
// everything works locally, where the file is on disk anyway.
function checkPopupReferences(manifest) {
  const popup = manifest.action?.default_popup;
  if (!popup) return;
  const file = path.join(EXT, popup);
  if (!fs.existsSync(file)) return;

  const html = fs.readFileSync(file, "utf8");
  const referenced = [
    ...[...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/<link[^>]+href="([^"]+)"/g)].map((m) => m[1]),
  ].filter((src) => !/^https?:/.test(src));

  for (const src of referenced) requireFile(src, `${popup}`);
}

// Same idea for the service worker, which pulls in its dependencies by name.
function checkWorkerImports(manifest) {
  const worker = manifest.background?.service_worker;
  if (!worker) return;
  const file = path.join(EXT, worker);
  if (!fs.existsSync(file)) return;

  const source = fs.readFileSync(file, "utf8");
  for (const match of source.matchAll(/importScripts\(\s*["']([^"']+)["']/g)) {
    requireFile(match[1], `${worker} importScripts`);
  }
}

function runTests() {
  process.stdout.write("running tests... ");
  try {
    execFileSync("npm", ["test"], { cwd: ROOT, stdio: "pipe" });
    console.log("passed");
  } catch (err) {
    console.log("FAILED");
    const output = `${err.stdout || ""}${err.stderr || ""}`;
    console.log(
      output
        .split("\n")
        .filter((line) => /^not ok|^# (tests|pass|fail)/.test(line))
        .join("\n")
    );
    fail("the test suite does not pass");
  }
}

function build(manifest) {
  fs.mkdirSync(DIST, { recursive: true });
  const stem = `GetBnBInvoice-${manifest.version}`;
  const staging = path.join(DIST, "GetBnBInvoice");
  const zip = path.join(DIST, `${stem}.zip`);

  fs.rmSync(staging, { recursive: true, force: true });
  fs.rmSync(zip, { force: true });
  // Named GetBnBInvoice inside the archive: unpacked extensions are identified
  // by their folder path, so the name people end up with has to be stable.
  fs.cpSync(EXT, staging, { recursive: true });

  for (const junk of fs.readdirSync(staging, { recursive: true })) {
    if (path.basename(junk) === ".DS_Store") fs.rmSync(path.join(staging, junk));
  }

  execFileSync("zip", ["-qr", zip, "GetBnBInvoice", "-x", "*.DS_Store"], { cwd: DIST });
  fs.rmSync(staging, { recursive: true, force: true });
  return zip;
}

const manifest = readManifest();
if (manifest) {
  checkManifest(manifest);
  checkPopupReferences(manifest);
  checkWorkerImports(manifest);
}

if (!process.argv.includes("--skip-tests")) runTests();

if (problems.length) {
  console.error("\nNot packaging — fix these first:\n");
  for (const problem of problems) console.error(`  · ${problem}`);
  process.exit(1);
}

const zip = build(manifest);
const { size } = fs.statSync(zip);
const files = execFileSync("unzip", ["-l", zip], { encoding: "utf8" })
  .trim()
  .split("\n")
  .at(-1)
  .trim()
  .split(/\s+/)
  .at(-2);

console.log(`\nPackaged ${manifest.name} ${manifest.version}`);
console.log(`  ${path.relative(ROOT, zip)}  ·  ${(size / 1024).toFixed(0)} KB  ·  ${files} files`);
console.log(`  ${manifest.content_scripts[0].matches.length} Airbnb domains supported`);
