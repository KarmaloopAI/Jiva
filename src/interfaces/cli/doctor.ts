/**
 * `jiva doctor`: checks the things that most often stop a first run from
 * working (Node version, config file, model key and endpoint, MCP servers,
 * workspace) and says what to do about each one.
 *
 * The checks take their I/O through `DoctorDeps` so they can be tested without
 * a network, a config file or spawning servers.
 */

import fs from 'fs';
import path from 'path';
import type { JivaConfig, MCPServerConfig, ModelConfig } from '../../core/config.js';
import { describeModelFailure } from '../../models/error-message.js';
import { hasCredentials } from '../../models/credentials.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail?: string;
  hint?: string;
}

export interface DoctorInput {
  nodeVersion: string;
  configPath: string;
  configExists: boolean;
  config?: JivaConfig;
  configError?: string;
  cwd: string;
}

export interface DoctorOptions {
  /** Skip the network call to each model. */
  offline?: boolean;
  /** Start each enabled MCP server and count its tools (slow: may download packages). */
  connect?: boolean;
}

export interface DoctorDeps {
  /** Absolute path of an executable on PATH, or null. */
  which(command: string): Promise<string | null>;
  testModel(model: ModelConfig, role: 'reasoning' | 'multimodal' | 'tool-calling'): Promise<{ success: boolean; error?: string; latency?: number }>;
  connectMcp(name: string, server: MCPServerConfig): Promise<{ tools: number }>;
  isWritable(dir: string): boolean;
}

const MIN_NODE_MAJOR = 22;

export function nodeMajor(version: string): number {
  return parseInt(version.replace(/^v/, '').split('.')[0], 10);
}

/** Remove any occurrence of a secret from text that might echo it back. */
export function redact(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('***');
  }
  return out;
}

function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function modelName(m: ModelConfig): string {
  return m.model || m.defaultModel || '';
}

async function checkModel(
  label: string,
  role: 'reasoning' | 'multimodal' | 'tool-calling',
  m: ModelConfig | undefined,
  required: boolean,
  opts: DoctorOptions,
  deps: DoctorDeps,
): Promise<Check[]> {
  const id = role;
  if (!m) {
    if (!required) return [];
    return [{
      id, label, status: 'fail', detail: 'not configured',
      hint: 'Run `jiva setup` to choose a provider and enter a key.',
    }];
  }

  const checks: Check[] = [];
  let host = m.endpoint;
  try { host = new URL(m.endpoint).host; } catch {
    return [{ id, label, status: 'fail', detail: `endpoint is not a URL: ${m.endpoint}`, hint: 'Run `jiva config` to fix the endpoint.' }];
  }

  const name = modelName(m);
  const summary = `${name || '(no model name)'} at ${host}`;
  const badStatus: CheckStatus = required ? 'fail' : 'warn';

  if (!hasCredentials(m)) {
    checks.push({
      id, label, status: badStatus, detail: `${summary}; no API key`,
      hint: 'Run `jiva config` to enter the key for this model.',
    });
    return checks;
  }
  if (!name) {
    checks.push({
      id, label, status: 'warn', detail: `${summary}`,
      hint: 'No model name is set; the provider may reject requests. Run `jiva config`.',
    });
  }

  const auth = m.apiKey || m.useGoogleADC ? 'key set' : 'no key';
  if (opts.offline) {
    if (name) checks.push({ id, label, status: 'ok', detail: `${summary}; ${auth} (not tested, --offline)` });
    return checks;
  }

  const result = await deps.testModel(m, role);
  if (result.success) {
    if (name) checks.push({ id, label, status: 'ok', detail: `${summary}; ${auth}, answered in ${result.latency ?? '?'}ms` });
  } else {
    const err = redact(oneLine(describeModelFailure(result.error ?? 'unknown error')), [m.apiKey]);
    checks.push({
      id, label, status: badStatus, detail: `${summary}; ${err}`,
      hint: 'Check the key, the endpoint and your network. `jiva config --show` prints what is saved.',
    });
  }
  return checks;
}

async function checkMcp(
  servers: Record<string, MCPServerConfig>,
  opts: DoctorOptions,
  deps: DoctorDeps,
): Promise<Check[]> {
  const entries = Object.entries(servers);
  if (entries.length === 0) {
    return [{
      id: 'mcp', label: 'MCP servers', status: 'ok',
      detail: 'none saved; Jiva adds the filesystem and shell servers when it starts',
    }];
  }

  const checks: Check[] = [];
  for (const [name, server] of entries) {
    const label = `MCP server ${name}`;
    const id = `mcp:${name}`;
    if (!server.enabled) {
      checks.push({ id, label, status: 'ok', detail: 'disabled' });
      continue;
    }

    if (server.url) {
      if (opts.connect) {
        checks.push(await connectCheck(id, label, name, server, deps));
      } else {
        checks.push({ id, label, status: 'ok', detail: `enabled, ${server.url} (not connected; use --connect)` });
      }
      continue;
    }

    const command = server.command ?? '';
    const found = command ? await deps.which(command) : null;
    if (!found) {
      checks.push({
        id, label, status: 'fail', detail: `command "${command}" not found on PATH`,
        hint: command === 'npx' ? 'Install Node.js with npm, which provides npx.' : `Install ${command} or disable the server in \`jiva config\`.`,
      });
      continue;
    }
    if (opts.connect) {
      checks.push(await connectCheck(id, label, name, server, deps));
    } else {
      checks.push({ id, label, status: 'ok', detail: `enabled, ${command} found (not started; use --connect)` });
    }
  }
  return checks;
}

async function connectCheck(id: string, label: string, name: string, server: MCPServerConfig, deps: DoctorDeps): Promise<Check> {
  try {
    const { tools } = await deps.connectMcp(name, server);
    return { id, label, status: 'ok', detail: `connected, ${tools} tool${tools === 1 ? '' : 's'}` };
  } catch (error) {
    const secrets = [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})];
    const msg = redact(oneLine(error instanceof Error ? error.message : String(error)), secrets);
    return { id, label, status: 'fail', detail: `could not connect: ${msg}`, hint: 'Check the command, its arguments and its environment in `jiva config`.' };
  }
}

export async function runChecks(input: DoctorInput, opts: DoctorOptions, deps: DoctorDeps): Promise<Check[]> {
  const checks: Check[] = [];

  const major = nodeMajor(input.nodeVersion);
  checks.push(
    major >= MIN_NODE_MAJOR
      ? { id: 'node', label: 'Node.js', status: 'ok', detail: input.nodeVersion }
      : {
          id: 'node', label: 'Node.js', status: 'fail', detail: `${input.nodeVersion}; Jiva needs ${MIN_NODE_MAJOR} or newer`,
          hint: 'The default filesystem server does not start on older Node. Install a current Node.js LTS.',
        },
  );

  if (input.configError) {
    checks.push({
      id: 'config', label: 'Config file', status: 'fail', detail: `${input.configPath}: ${oneLine(input.configError)}`,
      hint: 'Fix or delete the file, then run `jiva setup`.',
    });
  } else if (!input.configExists || !input.config) {
    checks.push({
      id: 'config', label: 'Config file', status: 'fail', detail: `${input.configPath} does not exist`,
      hint: 'Run `jiva setup`.',
    });
  } else {
    checks.push({ id: 'config', label: 'Config file', status: 'ok', detail: input.configPath });
  }

  const models = input.config?.models;
  if (input.config || input.configExists) {
    checks.push(...await checkModel('Reasoning model', 'reasoning', models?.reasoning, true, opts, deps));
    checks.push(...await checkModel('Multimodal model', 'multimodal', models?.multimodal, false, opts, deps));
    checks.push(...await checkModel('Tool-calling model', 'tool-calling', models?.toolCalling, false, opts, deps));
    checks.push(...await checkMcp(input.config?.mcpServers ?? {}, opts, deps));
  }

  const dir = input.cwd;
  const directive = ['jiva-directive.md', path.join('.jiva', 'directive.md')].find(f => fs.existsSync(path.join(dir, f)));
  checks.push(
    deps.isWritable(dir)
      ? { id: 'workspace', label: 'Workspace', status: 'ok', detail: `${dir} is writable${directive ? `; directive file ${directive}` : ''}` }
      : { id: 'workspace', label: 'Workspace', status: 'warn', detail: `${dir} is not writable`, hint: 'Jiva cannot edit files here. Start it from a folder you own.' },
  );

  return checks;
}

export function summarize(checks: Check[]): { ok: number; warn: number; fail: number } {
  return {
    ok: checks.filter(c => c.status === 'ok').length,
    warn: checks.filter(c => c.status === 'warn').length,
    fail: checks.filter(c => c.status === 'fail').length,
  };
}

/** Exit code for the command: 1 when any check failed, else 0 (warnings do not fail). */
export function exitCode(checks: Check[]): number {
  return checks.some(c => c.status === 'fail') ? 1 : 0;
}

export function formatChecks(checks: Check[], colour: { ok(s: string): string; warn(s: string): string; fail(s: string): string; dim(s: string): string }): string {
  const mark = { ok: colour.ok('✓'), warn: colour.warn('!'), fail: colour.fail('✗') };
  const lines: string[] = [];
  for (const c of checks) {
    lines.push(`${mark[c.status]} ${c.label}${c.detail ? colour.dim(`: ${c.detail}`) : ''}`);
    if (c.hint && c.status !== 'ok') lines.push(`    ${c.hint}`);
  }
  const s = summarize(checks);
  lines.push('');
  lines.push(s.fail > 0
    ? colour.fail(`${s.fail} problem${s.fail === 1 ? '' : 's'} found${s.warn ? `, ${s.warn} warning${s.warn === 1 ? '' : 's'}` : ''}.`)
    : s.warn > 0
      ? colour.warn(`No problems; ${s.warn} warning${s.warn === 1 ? '' : 's'}.`)
      : colour.ok('All checks passed.'));
  return lines.join('\n');
}

/** Real dependencies: PATH lookup and write test. Model and MCP probes are supplied by the caller. */
export async function whichOnPath(command: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (command.includes(path.sep) || (path.sep === '\\' && command.includes('/'))) {
    return fs.existsSync(command) ? command : null;
  }
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      const candidateUpper = path.join(dir, command + ext);
      for (const p of [candidate, candidateUpper]) {
        try {
          fs.accessSync(p, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
          if (fs.statSync(p).isFile()) return p;
        } catch { /* not here */ }
      }
    }
  }
  return null;
}

export function dirIsWritable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
