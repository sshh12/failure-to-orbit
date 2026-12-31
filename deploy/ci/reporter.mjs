/**
 * What tools/dev/remote.mjs reads of a test run on another machine: failures with their messages, and the tests that did not
 * run. Written after every file, so that a run broken off still says how far it came. CI_REPORT names the file.
 */
import fs from 'node:fs';
import path from 'node:path';

const MESSAGE_CHARS = 1500;
const root = process.cwd();
const rel = (file) => path.relative(root, file).replaceAll('\\', '/');
// (Colours are for a terminal, not for a file.)
const plain = (text) => String(text ?? '').replace(/\u001b\[[0-9;]*m/g, '').replaceAll(`${root}/`, '');

function told(error) {
  const frame = error.stacks?.find((s) => s.file && !s.file.includes('node_modules'));
  const at = frame ? `\nat ${rel(frame.file)}:${frame.line}` : '';
  return `${plain(`${error.name ? `${error.name}: ` : ''}${error.message}`).slice(0, MESSAGE_CHARS)}${error.diff ? `\n${plain(error.diff).slice(0, MESSAGE_CHARS)}` : ''}${at}`;
}

export default class {
  report = { done: false, passed: 0, failed: [], skipped: [], files: {}, unfinished: [] };

  write() {
    fs.mkdirSync(path.dirname(process.env.CI_REPORT), { recursive: true });
    fs.writeFileSync(process.env.CI_REPORT, JSON.stringify(this.report));
  }

  onTestRunStart(specifications) {
    this.report.unfinished = specifications.map((s) => rel(s.moduleId));
    this.write();
  }

  onTestModuleEnd(module) {
    const r = this.report;
    const file = rel(module.moduleId);
    r.unfinished = r.unfinished.filter((f) => f !== file);
    r.files[file] = Math.round(module.diagnostic().duration);
    for (const e of module.errors()) r.failed.push({ file, name: '(the file itself)', message: told(e) });
    for (const suite of module.children.allSuites()) for (const e of suite.errors()) r.failed.push({ file, name: suite.fullName, message: told(e) });
    for (const test of module.children.allTests()) {
      const { state, errors } = test.result();
      if (state === 'passed') r.passed++;
      else if (state === 'failed') r.failed.push({ file, name: test.fullName, message: (errors ?? []).map(told).join('\n') });
      else r.skipped.push({ file, name: test.fullName });
    }
    this.write();
  }

  onTestRunEnd(_modules, unhandled) {
    for (const e of unhandled) this.report.failed.push({ file: '', name: '(outside any test)', message: told(e) });
    this.report.done = true;
    this.write();
  }
}
