import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveStatePaths } from './state.mjs';

/**
 * Probe whether the installed Context Insight plugin (`dsh-context`) exposes
 * any third-party data source registration seam.
 *
 * Verified against `dsh-context@0.87.0`: it only consumes DSH internal
 * `sessionProjections` (`contextTimeline`, `contextHeaders`, `contextActivity`)
 * and does not expose a third-party data source registry. When unsupported,
 * governance state is exposed via standard workspace files
 * (`.dsh-context/active-brief.md` + `state.json`) and local HTTP endpoints.
 */
const pkgCache = new Map();

export function probeContextInsightCapability({ ctx, workspaceRoot, dshHome, policy } = {}) {
  const registeredSourceService = ctx?.get?.('contextInsightSources') ?? ctx?.get?.('dshContextSources');
  let installedVersion = null;
  let installed = false;

  if (dshHome) {
    const pkgPath = join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-context', 'package.json');
    if (pkgCache.has(pkgPath)) {
      ({ installed, version: installedVersion } = pkgCache.get(pkgPath));
    } else if (existsSync(pkgPath)) {
      installed = true;
      try { installedVersion = JSON.parse(readFileSync(pkgPath, 'utf8'))?.version ?? null; } catch {}
      pkgCache.set(pkgPath, { installed, version: installedVersion });
    }
  }

  const statePaths = resolveStatePaths(workspaceRoot, policy?.state_exposure);
  if (registeredSourceService && typeof registeredSourceService.register === 'function') {
    return {
      installed,
      version: installedVersion,
      supportsThirdPartyDataSource: true,
      mode: 'plugin-bridge',
      statePaths,
    };
  }

  return {
    installed,
    version: installedVersion,
    supportsThirdPartyDataSource: false,
    mode: 'state-files',
    reason: 'dsh-context does not expose a third-party data source API; using .dsh-context/active-brief.md and state.json with next-turn hot reload.',
    statePaths,
  };
}
