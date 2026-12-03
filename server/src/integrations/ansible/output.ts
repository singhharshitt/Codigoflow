/**
 * Turns raw ansible / ansible-playbook output into an honest, structured summary.
 *
 * Exit code 0 is not enough: Ansible exits 0 when an inventory parsed to zero hosts, when a
 * play's host pattern matched nothing ("skipping: no hosts matched"), or when a --limit
 * excluded everything. Those cases are reported as `empty` / not ok here.
 */

export type HostCounts = {
  ok: number;
  changed: number;
  unreachable: number;
  failed: number;
  skipped: number;
  rescued: number;
  ignored: number;
};

export type AnsibleTask = {
  play?: string;
  name: string;
  results: Array<{ host: string; status: 'ok' | 'changed' | 'skipped' | 'failed' | 'unreachable' | 'ignored'; msg?: string }>;
};

export type AnsibleOutcome = 'succeeded' | 'changed' | 'failed' | 'unreachable' | 'empty';

export type AnsibleSummary = {
  ok: boolean;
  outcome: AnsibleOutcome;
  message: string;
  hosts: Record<string, HostCounts>;
  totals: HostCounts & { hosts: number };
  tasks: AnsibleTask[];
  warnings: string[];
  /** plays whose host pattern matched nothing */
  skippedPlays: string[];
};

const EMPTY_COUNTS = (): HostCounts => ({ ok: 0, changed: 0, unreachable: 0, failed: 0, skipped: 0, rescued: 0, ignored: 0 });

// Matches Ansible warnings that mean "nothing was actually targeted".
const EMPTY_TARGET_WARNINGS = [
  /No inventory was parsed/i,
  /provided hosts list is empty/i,
  /Could not match supplied host pattern/i,
  /Unable to parse .* as an inventory source/i,
  /No hosts matched, nothing to do/i,
];

// Strip ANSI colour codes (ANSIBLE_FORCE_COLOR or a tty can add them).
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

function firstLine(s: string): string {
  return s.replace(/^[\s'"]+|[\s'"]+$/g, '').split(/\r?\n/)[0].slice(0, 300);
}

function finish(
  hosts: Record<string, HostCounts>,
  tasks: AnsibleTask[],
  warnings: string[],
  skippedPlays: string[],
  exitCode: number,
  what: string,
  playbookMode: boolean,
): AnsibleSummary {
  const totals = { ...EMPTY_COUNTS(), hosts: Object.keys(hosts).length };
  for (const c of Object.values(hosts)) {
    for (const k of Object.keys(EMPTY_COUNTS()) as Array<keyof HostCounts>) totals[k] += c[k];
  }
  const emptyWarning = warnings.find((w) => EMPTY_TARGET_WARNINGS.some((re) => re.test(w)));

  let outcome: AnsibleOutcome;
  let message: string;
  if (totals.unreachable > 0) {
    outcome = 'unreachable';
    const names = Object.entries(hosts).filter(([, c]) => c.unreachable > 0).map(([h]) => h);
    message = `${what}: ${names.length} host(s) unreachable (${names.join(', ')})`;
  } else if (totals.failed > 0 || (exitCode !== 0 && totals.hosts > 0)) {
    outcome = 'failed';
    const names = Object.entries(hosts).filter(([, c]) => c.failed > 0).map(([h]) => h);
    message = `${what}: failed on ${names.length ? names.join(', ') : 'one or more hosts'} (exit ${exitCode})`;
  } else if (totals.hosts === 0) {
    outcome = exitCode === 0 ? 'empty' : 'failed';
    message =
      exitCode === 0
        ? `${what}: no hosts were targeted${emptyWarning ? ` (${emptyWarning})` : skippedPlays.length ? ' (no hosts matched the play)' : ''} - nothing ran`
        : `${what}: failed before reaching any host (exit ${exitCode})${emptyWarning ? ` - ${emptyWarning}` : warnings[0] ? ` - ${warnings[0]}` : ''}`;
  } else if (playbookMode && skippedPlays.length > 0) {
    outcome = 'empty';
    message = `${what}: ${skippedPlays.length} play(s) matched no hosts (${skippedPlays.join(', ')})`;
  } else if (totals.changed > 0) {
    outcome = 'changed';
    message = `${what}: ${totals.hosts} host(s) ok, ${totals.changed} change(s)`;
  } else {
    outcome = 'succeeded';
    message = `${what}: ${totals.hosts} host(s) ok, no changes`;
  }
  const ok = outcome === 'succeeded' || outcome === 'changed';
  return { ok, outcome, message, hosts, totals, tasks, warnings, skippedPlays };
}

function collectWarnings(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = l.match(/^\[(WARNING|DEPRECATION WARNING)\]:\s*(.*)$/);
    if (m) out.push(m[2].trim());
  }
  return [...new Set(out)];
}

/** ansible-playbook output (default or yaml stdout callback). */
export function parsePlaybookOutput(raw: string, exitCode: number, what = 'Playbook'): AnsibleSummary {
  const lines = stripAnsi(raw).split(/\r?\n/);
  const hosts: Record<string, HostCounts> = {};
  const tasks: AnsibleTask[] = [];
  const skippedPlays: string[] = [];
  let play: string | undefined;
  let current: AnsibleTask | undefined;
  let inRecap = false;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m: RegExpMatchArray | null;
    if ((m = l.match(/^PLAY \[(.*)\] \**\s*$/))) {
      play = m[1];
      current = undefined;
      inRecap = false;
      continue;
    }
    if (/^PLAY RECAP \**/.test(l)) {
      inRecap = true;
      current = undefined;
      continue;
    }
    if (/^skipping: no hosts matched/.test(l)) {
      if (play !== undefined) skippedPlays.push(play);
      continue;
    }
    if ((m = l.match(/^(?:TASK|RUNNING HANDLER) \[(.*)\] \**\s*$/))) {
      current = { play, name: m[1], results: [] };
      tasks.push(current);
      inRecap = false;
      continue;
    }
    if (inRecap && (m = l.match(/^(\S+)\s*:\s*(.*)$/))) {
      const counts = EMPTY_COUNTS();
      let any = false;
      for (const [, k, v] of m[2].matchAll(/(\w+)=(\d+)/g)) {
        if (k in counts) {
          counts[k as keyof HostCounts] = Number(v);
          any = true;
        }
      }
      if (any) hosts[m[1]] = counts;
      continue;
    }
    if (!current) continue;
    if ((m = l.match(/^(ok|changed|skipping|fatal|failed): \[([^\]]+)\](?::\s*(.*))?/))) {
      const word = m[1];
      const host = m[2].split(' -> ')[0];
      const rest = m[3] ?? '';
      let status: AnsibleTask['results'][number]['status'] =
        word === 'skipping' ? 'skipped' : word === 'fatal' || word === 'failed' ? 'failed' : (word as 'ok' | 'changed');
      if (/UNREACHABLE!/.test(rest)) status = 'unreachable';
      let msg: string | undefined;
      if (status === 'failed' || status === 'unreachable') {
        // Next "msg:" line (yaml callback) or the JSON "msg" field (default callback).
        const json = rest.match(/"msg":\s*"((?:[^"\\]|\\.)*)"/);
        if (json) msg = firstLine(json[1].replace(/\\n/g, ' '));
        for (let j = i + 1; !msg && j < Math.min(i + 12, lines.length); j++) {
          const y = lines[j].match(/^\s+msg:\s*(.*)$/);
          if (y) msg = firstLine(y[1]);
        }
        if (lines.slice(i + 1, i + 14).some((x) => /^\.\.\.ignoring/.test(x))) status = 'ignored';
      }
      current.results.push({ host, status, msg });
    }
  }
  return finish(hosts, tasks, collectWarnings(lines), skippedPlays, exitCode, what, true);
}

/** `ansible <pattern> -m <module>` output: "host | SUCCESS => {...}" blocks. */
export function parseAdHocOutput(raw: string, exitCode: number, what = 'Ad-hoc'): AnsibleSummary {
  const lines = stripAnsi(raw).split(/\r?\n/);
  const hosts: Record<string, HostCounts> = {};
  const task: AnsibleTask = { name: what, results: [] };
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\S+) \| (SUCCESS|CHANGED|FAILED!|UNREACHABLE!)(?: \| rc=\d+)? (?:=>|>>)(.*)$/);
    if (!m) continue;
    const [, host, word, rest] = m;
    const c = (hosts[host] ??= EMPTY_COUNTS());
    let status: AnsibleTask['results'][number]['status'];
    if (word === 'SUCCESS') { c.ok++; status = 'ok'; }
    else if (word === 'CHANGED') { c.ok++; c.changed++; status = 'changed'; }
    else if (word === 'FAILED!') { c.failed++; status = 'failed'; }
    else { c.unreachable++; status = 'unreachable'; }
    let msg: string | undefined;
    if (status === 'failed' || status === 'unreachable') {
      const block = [rest, ...lines.slice(i + 1, i + 15)].join('\n');
      const mm = block.match(/"msg":\s*"((?:[^"\\]|\\.)*)"/);
      msg = mm ? firstLine(mm[1].replace(/\\n/g, ' ')) : undefined;
    }
    task.results.push({ host, status, msg });
  }
  return finish(hosts, task.results.length ? [task] : [], collectWarnings(lines), [], exitCode, what, false);
}

/** `ansible-inventory --list` JSON: count real hosts (implicit localhost is not listed). */
export function summarizeInventory(json: string): { hosts: string[]; groups: string[] } {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { hosts: [], groups: [] };
  }
  const meta = (data._meta as { hostvars?: Record<string, unknown> } | undefined)?.hostvars ?? {};
  const hosts = new Set(Object.keys(meta));
  const groups: string[] = [];
  for (const [g, v] of Object.entries(data)) {
    if (g === '_meta') continue;
    groups.push(g);
    for (const h of ((v as { hosts?: string[] })?.hosts ?? [])) hosts.add(h);
  }
  return { hosts: [...hosts].sort(), groups: groups.filter((g) => g !== 'all').sort() };
}

/** Readable text log: tasks with per-host results, then the play recap table. */
export function formatSummary(s: AnsibleSummary): string {
  const out: string[] = [s.message, ''];
  let play: string | undefined;
  for (const t of s.tasks) {
    if (t.play !== undefined && t.play !== play) {
      play = t.play;
      out.push(`PLAY: ${play}`);
    }
    const per = t.results.map((r) => `${r.host}=${r.status}${r.msg ? ` (${r.msg})` : ''}`).join(', ');
    out.push(`  ${t.name}: ${per || 'no results'}`);
  }
  if (s.skippedPlays.length) out.push('', `Plays with no matching hosts: ${s.skippedPlays.join(', ')}`);
  if (Object.keys(s.hosts).length) {
    out.push('', 'HOST                    ok  changed  failed  skipped  unreachable');
    for (const [h, c] of Object.entries(s.hosts)) {
      out.push(`${h.padEnd(22)} ${String(c.ok).padStart(3)} ${String(c.changed).padStart(8)} ${String(c.failed).padStart(7)} ${String(c.skipped).padStart(8)} ${String(c.unreachable).padStart(12)}`);
    }
  }
  if (s.warnings.length) out.push('', ...s.warnings.map((w) => `WARNING: ${w}`));
  return out.join('\n');
}
