#!/usr/bin/env node
// Validate the OpenCode skills in .opencode/skills.
//
// Checks that every skill has usable frontmatter (name + description), a
// kebab-case id, no duplicate ids, and that relative links to supporting files
// exist. Run with `npm run check:skills`; CI runs it on every push.

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skillsDir = join(root, '.opencode', 'skills');
const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const errors = [];
const skills = [];

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return null;

  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const entry = line.match(/^([A-Za-z0-9_/-]+):\s*(.*)$/);
    if (!entry) continue;
    meta[entry[1]] = entry[2].trim().replace(/^["']|["']$/g, '');
  }
  return meta;
}

function checkSkill(id, file) {
  const where = relative(root, file);
  const content = readFileSync(file, 'utf8');
  const meta = parseFrontmatter(content);

  if (!ID_PATTERN.test(id)) {
    errors.push(`${where}: id "${id}" is not lowercase kebab-case`);
  }
  if (!meta) {
    errors.push(`${where}: missing frontmatter (--- ... ---)`);
    return;
  }
  if (!meta.name) errors.push(`${where}: frontmatter is missing "name"`);
  if (!meta.description) {
    errors.push(`${where}: frontmatter is missing "description" (the model uses it to find the skill)`);
  } else if (meta.description.length < 40) {
    errors.push(`${where}: description is too short to advertise the skill`);
  }

  const baseDir = statSync(file).isDirectory() ? file : dirname(file);

  // Bundled scripts must at least parse.
  const scriptsDir = join(baseDir, 'scripts');
  if (existsSync(scriptsDir)) {
    for (const file of readdirSync(scriptsDir).filter((f) => f.endsWith('.mjs') || f.endsWith('.js'))) {
      try {
        execFileSync(process.execPath, ['--check', join(scriptsDir, file)], { stdio: 'pipe' });
      } catch (error) {
        errors.push(`${where}: scripts/${file} fails node --check: ${String(error.stderr || error.message).trim()}`);
      }
    }
  }

  // Supporting files referenced as references/... or scripts/... must exist.
  for (const link of content.matchAll(/\((?:\.\/)?((?:references|scripts)\/[^)\s]+)\)/g)) {
    if (!existsSync(join(baseDir, link[1]))) {
      errors.push(`${where}: broken link to ${link[1]}`);
    }
  }

  skills.push({ id, name: meta.name, file: where });
}

if (existsSync(skillsDir)) {
  for (const entry of readdirSync(skillsDir)) {
    const path = join(skillsDir, entry);
    if (statSync(path).isDirectory()) {
      const skillFile = join(path, 'SKILL.md');
      if (existsSync(skillFile)) checkSkill(entry, skillFile);
    } else if (entry.endsWith('.md')) {
      checkSkill(entry.replace(/\.md$/, ''), path);
    }
  }
}

const seen = new Set();
for (const skill of skills) {
  if (seen.has(skill.id)) errors.push(`duplicate skill id: ${skill.id}`);
  seen.add(skill.id);
}

if (skills.length === 0) errors.push('no skills found in .opencode/skills');

for (const skill of skills) {
  console.log(`ok   ${skill.id.padEnd(18)} ${skill.name ?? ''}`);
}
console.log(`\n${skills.length} skill(s) checked`);

if (errors.length > 0) {
  console.error('\nSkill problems:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
