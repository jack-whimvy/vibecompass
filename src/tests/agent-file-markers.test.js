import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initializeProjectMemory } from '../init.js';
import { refreshWorkflow } from '../refresh-workflow.js';
import { getProjectStatus } from '../status.js';
import { syncAgentInstructionFiles } from '../generators/agent-files/index.js';
import { END_MARKER, START_MARKER, applyManagedBlock, renderManagedBlock } from '../generators/agent-files/markers.js';

// D-431 item 6: an update keeps the gap between the managed block and the
// text after it, so a second write is byte-identical.

const BODY = '# Project\n\nThe instructions.';
const NEXT = '<!-- BEGIN:nextjs-agent-rules -->\nThis is not the Next.js you know.\n<!-- END:nextjs-agent-rules -->\n';

/** The whole-block writer as it was at package 01ee716 (core 0.20.2), for the files it got right. */
function applyManagedBlockAt01ee716(existingContent, generatedContent, options = {}) {
  const block = renderManagedBlock(generatedContent);
  if (existingContent === null) return { status: 'create', content: block, warning: null };
  const startIndex = existingContent.indexOf(START_MARKER);
  const endIndex = existingContent.indexOf(END_MARKER);
  if (startIndex === -1 && endIndex === -1) {
    if (options.adoptExisting) {
      const separator = existingContent === '' || existingContent.endsWith('\n') ? '' : '\n';
      return { status: 'adopt', content: `${existingContent}${separator}${block}`, warning: null };
    }
    return { status: 'warning', content: existingContent, warning: 'Existing file has no VibeCompass managed markers; left untouched.' };
  }
  if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
    return { status: 'warning', content: existingContent, warning: 'Existing file has incomplete VibeCompass managed markers; left untouched.' };
  }
  const before = existingContent.slice(0, startIndex);
  const rawAfter = existingContent.slice(endIndex + END_MARKER.length);
  const after = rawAfter.trim() === '' ? '' : rawAfter;
  const beforeSeparator = before === '' || before.endsWith('\n') ? '' : '\n';
  const afterSeparator = after === '' || after.startsWith('\n') ? '' : '\n';
  return { status: 'update', content: `${before}${beforeSeparator}${block}${afterSeparator}${after}`, warning: null };
}

function writeTimes(content, times, body = BODY) {
  let current = content;
  const outputs = [];
  for (let index = 0; index < times; index += 1) {
    current = applyManagedBlock(current, body).content;
    outputs.push(current);
  }
  return outputs;
}

function gapAfterBlock(content) {
  const end = content.indexOf(END_MARKER) + END_MARKER.length;
  const rest = content.slice(end);
  const match = /^(\r?\n)*/.exec(rest);
  return match[0].split('\n').length - 2; // blank lines between the end marker's line and the next text
}

test('an update keeps the gap after the block, and repeated writes are byte-identical', () => {
  for (const gap of [0, 1, 3, 18]) {
    const start = `${renderManagedBlock('# Old\n\nOld instructions.')}${'\n'.repeat(gap)}${NEXT}`;
    const [first, second, third] = writeTimes(start, 3);
    assert.equal(gapAfterBlock(first), gap, `gap ${gap} after one write`);
    assert.equal(second, first, `gap ${gap}: the second write changes nothing`);
    assert.equal(third, first, `gap ${gap}: the third write changes nothing`);
    assert.ok(first.endsWith(NEXT), 'the text after the block is kept whole');
    assert.ok(first.startsWith(renderManagedBlock(BODY)), 'the block is the new one');
  }
});

test('the block between other text keeps the gaps on both sides', () => {
  const start = `# Developer notes\n\nKeep these.\n\n${renderManagedBlock('# Old')}\n${NEXT}`;
  const [first, second] = writeTimes(start, 2);
  assert.equal(first, `# Developer notes\n\nKeep these.\n\n${renderManagedBlock(BODY)}\n${NEXT}`);
  assert.equal(second, first);
});

test('text right after the end marker on its line gets the block\'s own line break, and stays put after that', () => {
  const start = `${START_MARKER}\n# Old\n${END_MARKER}Trailing words.\n`;
  const [first, second] = writeTimes(start, 2);
  assert.equal(first, `${renderManagedBlock(BODY)}Trailing words.\n`);
  assert.equal(second, first);
});

test('spaces or tabs after the end marker on its line add no blank line (pass 1, R1.10)', () => {
  for (const trailing of ['  ', '\t', ' \t ']) {
    const start = `${START_MARKER}\n# Old\n${END_MARKER}${trailing}\nNext rules.\n`;
    const [first, second] = writeTimes(start, 2);
    assert.equal(first, `${renderManagedBlock(BODY)}Next rules.\n`, JSON.stringify(trailing));
    assert.equal(second, first);
  }
  const gapped = `${START_MARKER}\n# Old\n${END_MARKER}  \n\nNext rules.\n`;
  assert.equal(writeTimes(gapped, 1)[0], `${renderManagedBlock(BODY)}\nNext rules.\n`, 'the one blank line stays one');
});

test('a CRLF file keeps its gap after the first write', () => {
  const start = `${START_MARKER}\r\n# Old\r\n${END_MARKER}\r\n\r\nNext rules.\r\n`;
  const [first, second, third] = writeTimes(start, 3);
  assert.equal(first, `${renderManagedBlock(BODY)}\r\nNext rules.\r\n`);
  assert.equal(second, first);
  assert.equal(third, first);
});

test('a file with nothing after the block is written exactly as at 01ee716', () => {
  const blockOld = renderManagedBlock('# Old\n\nOld instructions.');
  const cases = [
    blockOld,
    blockOld.trimEnd(),
    `${blockOld}\n\n\n`,
    `${blockOld}  \n\t\n`,
    `# Notes\n\n${blockOld}`,
    `# Notes\n${blockOld}\n`,
    `# Notes${blockOld}`,
    renderManagedBlock(BODY),
  ];
  for (const existing of cases) {
    const now = applyManagedBlock(existing, BODY);
    const then = applyManagedBlockAt01ee716(existing, BODY);
    assert.deepEqual(now, then, JSON.stringify(existing));
    assert.equal(applyManagedBlock(now.content, BODY).content, now.content, 'and a second write changes nothing');
  }
  // Creating and the two refusals are as they were too.
  for (const [existing, options] of [[null, {}], ['# Mine\n', {}], [`${START_MARKER}\nno end\n`, {}]]) {
    assert.deepEqual(applyManagedBlock(existing, BODY, options), applyManagedBlockAt01ee716(existing, BODY, options));
  }
});

test('the adopt path appends the block, and later writes keep the file as it is', () => {
  for (const existing of ['# Mine\n\nMy rules.\n', '# Mine\n\nMy rules.', '']) {
    const adopted = applyManagedBlock(existing, BODY, { adoptExisting: true });
    assert.equal(adopted.status, 'adopt');
    assert.deepEqual(adopted, applyManagedBlockAt01ee716(existing, BODY, { adoptExisting: true }));
    const [first, second] = writeTimes(adopted.content, 2);
    assert.equal(first, adopted.content);
    assert.equal(second, adopted.content);
  }
});

async function tempProject(t) {
  const tempDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vibecompass-markers-')));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const rootDir = path.join(tempDir, '.compass');
  await initializeProjectMemory({
    cwd: tempDir,
    rootDir,
    name: 'Markers Test',
    mode: 'local-only',
    repos: [{ id: 'app', remote: 'https://github.com/example/app.git' }],
    bootstrap: { workflow: true, claude: true },
  });
  await syncAgentInstructionFiles({ cwd: tempDir, rootDir, toolingRootDir: tempDir });
  return { tempDir, rootDir };
}

test('a file whose gap after the block was trimmed by hand reads as current in status and a refresh dry run', async (t) => {
  const { tempDir, rootDir } = await tempProject(t);
  const agentsPath = path.join(tempDir, 'AGENTS.md');
  const written = await readFile(agentsPath, 'utf8');
  // Another tool's rules follow the block, as Next.js's do in an AGENTS.md;
  // the owner trimmed the gap to one blank line after it had grown.
  await writeFile(agentsPath, `${written}\n${NEXT}`, 'utf8');
  for (let round = 0; round < 3; round += 1) {
    const status = await getProjectStatus({ cwd: tempDir, rootDir });
    const agents = status.agentFiles.results.find((item) => item.relativePath === 'AGENTS.md');
    assert.equal(agents.status, 'current', `status, round ${round}`);
    assert.equal(agents.changed, false);
    const refresh = await refreshWorkflow({ cwd: tempDir, rootDir, toolingRootDir: tempDir });
    const planned = refresh.agentFileSync.results.find((item) => item.relativePath === 'AGENTS.md');
    assert.equal(planned.changed, false, `refresh dry run, round ${round}`);
    assert.equal(planned.status, 'unchanged');
    // A real write leaves the file byte-identical.
    await syncAgentInstructionFiles({ cwd: tempDir, rootDir, toolingRootDir: tempDir });
    assert.equal(await readFile(agentsPath, 'utf8'), `${written}\n${NEXT}`);
  }
});
