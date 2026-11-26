import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TARGETS, type ScenarioResult } from './scenarios';
import { fmtMB } from './tools';

export interface RunInfo {
  startedAt: string;
  durationS: number;
  quick: boolean;
  launch: string;
  url: string;
  env: unknown;
  host: { os: string; cpu: string; cores: number; ramGB: number; node: string };
  memorySamples: number;
}

export function hostInfo(): RunInfo['host'] {
  return {
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: os.cpus()[0]?.model.trim() ?? 'unknown',
    cores: os.cpus().length,
    ramGB: Math.round(os.totalmem() / 1073741824),
    node: process.version,
  };
}

const esc = (s: string | number) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

function table(headers: string[], rows: (string | number)[][]): string {
  return [`| ${headers.map(esc).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');
}

export function verdict(results: ScenarioResult[], strict: boolean) {
  const all = results.flatMap((r) => r.checks.map((c) => ({ ...c, scenario: r.id })));
  const hard = all.filter((c) => c.kind === 'hard');
  const perf = all.filter((c) => c.kind === 'perf');
  const hardFail = hard.filter((c) => !c.pass);
  const perfMiss = perf.filter((c) => !c.pass);
  const pass = hardFail.length === 0 && (!strict || perfMiss.length === 0);
  return { all, hard, perf, hardFail, perfMiss, pass };
}

export function writeReport(dir: string, info: RunInfo, results: ScenarioResult[], strict: boolean): string {
  const v = verdict(results, strict);
  const env = info.env as {
    adapter?: { vendor: string; architecture: string; description: string; isFallbackAdapter: boolean };
    userAgent?: string;
    codecs?: { label: string; decodeHardware: boolean; encodeHardware: boolean }[];
  };
  const a = env.adapter;
  const lines: string[] = [];
  lines.push('# Cardboard NLE engine: end-to-end stress test');
  lines.push('');
  lines.push(`**Result: ${v.pass ? 'PASS' : 'FAIL'}.** Correctness checks ${v.hard.length - v.hardFail.length}/${v.hard.length} passed. Performance targets ${v.perf.length - v.perfMiss.length}/${v.perf.length} met${strict ? ' (strict: targets are required)' : ''}.`);
  lines.push('');
  lines.push(table(['', ''], [
    ['Started', info.startedAt],
    ['Duration', `${info.durationS.toFixed(0)} s${info.quick ? ' (quick mode)' : ''}`],
    ['Host', `${info.host.os}, ${info.host.cpu} (${info.host.cores} threads), ${info.host.ramGB} GB RAM`],
    ['Browser', `${info.launch}; ${env.userAgent ?? ''}`],
    ['GPU adapter', a ? `${a.vendor} / ${a.architecture} / ${a.description}${a.isFallbackAdapter ? ' (fallback adapter)' : ''}` : 'n/a'],
    ['H.264 in WebCodecs', (env.codecs ?? []).map((c) => `${c.label}: decode ${c.decodeHardware ? 'HW' : 'SW'}, encode ${c.encodeHardware ? 'HW' : 'SW'}`).join('; ')],
  ]));
  lines.push('');
  if (v.hardFail.length || v.perfMiss.length) {
    lines.push('## Failures and missed targets');
    lines.push('');
    lines.push(table(['scenario', 'kind', 'check', 'detail'], [...v.hardFail, ...v.perfMiss].map((c) => [c.scenario, c.kind === 'hard' ? 'FAIL' : 'MISS', c.name, c.detail])));
    lines.push('');
  }
  for (const r of results) {
    lines.push(`## ${r.title}`);
    lines.push('');
    const mem = r.peakMemory ? `, peak browser memory ${fmtMB(r.peakMemory.privateBytes)}${r.peakMemory.gpuBytes !== null ? `, GPU ${fmtMB(r.peakMemory.gpuBytes)}` : ''}` : '';
    lines.push(`\`${r.id}\` took ${(r.ms / 1000).toFixed(1)} s${mem}.`);
    lines.push('');
    if (r.error) {
      lines.push('```');
      lines.push(r.error.slice(0, 3000));
      lines.push('```');
      lines.push('');
    }
    for (const t of r.tables) {
      lines.push(`**${t.title}**`);
      lines.push('');
      lines.push(table(t.headers, t.rows));
      lines.push('');
    }
    for (const n of r.notes) lines.push(`${n}`, '');
    lines.push(table(['check', 'kind', 'result', 'detail'], r.checks.map((c) => [c.name, c.kind, c.pass ? 'pass' : c.kind === 'hard' ? 'FAIL' : 'MISS', c.detail])));
    lines.push('');
  }
  lines.push('## Targets');
  lines.push('');
  lines.push(table(['target', 'value'], Object.entries(TARGETS).map(([k, val]) => [k, k.endsWith('Bytes') ? fmtMB(val) : val])));
  lines.push('');
  const md = lines.join('\n');
  fs.writeFileSync(path.join(dir, 'report.md'), md);
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ info, verdict: { pass: v.pass, hardFailed: v.hardFail.length, perfMissed: v.perfMiss.length }, results }, null, 2));
  return md;
}
