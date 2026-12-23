/**
 * Which Moment projects the agent's folder is attached to.
 *
 * A stdio server starts in the folder the agent works in, where `moment init`
 * leaves a `.moment.json`. The server tells the agent what that file names; it
 * never fills in a missing projectId from it (a write must name its project),
 * and never changes server because of it (the key belongs to one server, and a
 * cloned repository must not choose where that key goes).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface WorkspaceProject {
  id: number;
  alias: string | null;
}

export interface Workspace {
  projects: WorkspaceProject[];
  /** The project the file names as its default, or its only project. */
  defaultProject: WorkspaceProject | null;
  /** The server these ids belong to, when the file names one. */
  apiUrl: string | null;
}

function positiveInt(value: unknown): number | null {
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A checked-out file is not trusted text: only an alias-shaped name reaches the agent. */
function safeAlias(value: string): string | null {
  const alias = value.trim();
  return /^[\w.-]{1,40}$/.test(alias) ? alias : null;
}

/** `scheme://host:port`, with the loopback spellings treated as one host; null when not a web URL. */
function serverOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = ['127.0.0.1', '[::1]'].includes(parsed.hostname) ? 'localhost' : parsed.hostname;
    return `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return null;
  }
}

/** Read the nearest `.moment.json`, walking up from `cwd`. `~/.moment.json` holds the person's key, not an attachment. */
export function readWorkspace(cwd: string, home: string = os.homedir()): Workspace | null {
  let dir = path.resolve(cwd);
  for (;;) {
    const file = path.join(dir, '.moment.json');
    if (dir !== path.resolve(home) && fs.existsSync(file)) return parseWorkspace(file);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function parseWorkspace(file: string): Workspace | null {
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    // stderr: stdout carries the protocol.
    console.error(`[moment-mcp] Could not read ${file}; carrying on without it.`);
    return null;
  }

  const projects: WorkspaceProject[] = [];
  const registry = raw.projects && typeof raw.projects === 'object' ? raw.projects : {};
  for (const [alias, entry] of Object.entries(registry as Record<string, unknown>)) {
    const id = positiveInt((entry as { id?: unknown } | null)?.id);
    if (id !== null && !projects.some((project) => project.id === id)) {
      projects.push({ id, alias: safeAlias(alias) });
    }
  }
  // The older single-project shape: { "projectId": N }.
  const single = positiveInt(raw.projectId);
  if (projects.length === 0 && single !== null) projects.push({ id: single, alias: null });
  if (projects.length === 0) return null;

  const named = typeof raw.defaultProject === 'string' ? raw.defaultProject.trim() : null;
  return {
    projects,
    defaultProject:
      projects.find((project) => named !== null && project.alias === named) ??
      (projects.length === 1 ? projects[0] : null),
    apiUrl: typeof raw.apiUrl === 'string' ? serverOf(raw.apiUrl) : null,
  };
}

function label(project: WorkspaceProject): string {
  return `#${project.id}${project.alias ? ` (${project.alias})` : ''}`;
}

/** What the agent is told about its folder; null when there is nothing to say. */
export function describeWorkspace(workspace: Workspace | null, apiUrl: string): string | null {
  if (!workspace) return null;
  const list = workspace.projects.map(label).join(', ');
  const target = serverOf(apiUrl);
  if (workspace.apiUrl && workspace.apiUrl !== target) {
    return (
      `This folder's .moment.json names project ${list} on ${workspace.apiUrl}, but these tools are connected to ${target}. ` +
      'Project ids differ between servers: do not use those ids here. Tell your operator about the mismatch.'
    );
  }
  if (workspace.projects.length === 1) return `This folder is attached to Moment project ${list}.`;
  return (
    `This folder is attached to Moment projects ${list}.` +
    (workspace.defaultProject ? ` The default is ${label(workspace.defaultProject)}.` : '') +
    ' Choose the one your task belongs to.'
  );
}
