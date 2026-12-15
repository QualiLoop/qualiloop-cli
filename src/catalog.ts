/**
 * The shared actions, as QualiLoop describes them.
 *
 * The MCP server builds its tools from this list. It asks the signed-in
 * QualiLoop for it, which answers with the actions that user may run (their
 * role, and super admin for the few that take one), and falls back to the copy
 * bundled with this package (exported from QualiLoop for each release). The
 * bundled copy has every action but the super-admin-only ones.
 *
 * An action that deletes is marked (`confirm: always`) and says in
 * its description to ask the user first, and the catalog carries the operator
 * guide the in-app assistant works from, so both use QualiLoop alike. An action
 * that changes what the judge flags is marked too (`guarded`).
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { QualiloopClient } from './api.js';

export interface ActionSpec {
  name: string;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  read_only: boolean;
  launches_work: boolean;
  roles: string[];
  cli: string;
  available: boolean;
  /** always for an action that deletes; missing from older servers. */
  confirm?: 'never' | 'always';
  /**
   * Every call changes what the judge flags: the first returns a preview
   * and a confirm token. Missing from servers before it.
   */
  guarded?: boolean;
  /** Arguments that make a call of it guarded, such as judging_instructions. */
  guarded_arguments?: string[];
  /** Only a QualiLoop super admin may run it; never in the bundled copy. */
  super_admin_only?: boolean;
}

interface CatalogFile {
  actions: ActionSpec[];
  guide?: string;
}

let bundled: CatalogFile | undefined;

const readBundled = (): CatalogFile => {
  if (!bundled) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    bundled = JSON.parse(readFileSync(path.join(here, 'catalog.json'), 'utf8')) as CatalogFile;
  }
  return bundled;
};

export const bundledCatalog = (): ActionSpec[] => readBundled().actions;

/** How to use the actions well: the guide the in-app assistant works from too. */
export const bundledGuide = (): string => readBundled().guide ?? '';

/** The signed-in user's own catalog when reachable, else the bundled one. */
export const loadCatalog = async (client: QualiloopClient): Promise<ActionSpec[]> => {
  if (!client.isSignedIn()) return bundledCatalog();
  try {
    const body = await client.request<{ actions: ActionSpec[] }>('GET', '/v1/actions');
    return body.actions?.length ? body.actions : bundledCatalog();
  } catch {
    return bundledCatalog();
  }
};
