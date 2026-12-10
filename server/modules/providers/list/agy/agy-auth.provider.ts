import { execFile } from 'node:child_process';

import { resolveAgyCommand } from '@/modules/providers/list/agy/agy-acp-client.js';
import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { probeCliVersion } from '@/shared/utils.js';

const STATUS_TIMEOUT_MS = 15_000;

/** Reads `agy login --status`: "Signed in as <email> (Google OAuth)." or a not-signed-in line. */
function readLoginStatus(): Promise<{ authenticated: boolean; email: string | null; method: string | null; error?: string }> {
  return new Promise((resolve) => {
    execFile(resolveAgyCommand(), ['login', '--status'], { timeout: STATUS_TIMEOUT_MS }, (error, stdout, stderr) => {
      const output = `${stdout ?? ''}\n${stderr ?? ''}`;
      const match = output.match(/Signed in as\s+(\S+@\S+?)\s*(?:\(([^)]+)\))?\.?\s*$/m);
      if (match) {
        resolve({ authenticated: true, email: match[1], method: match[2] ?? 'oauth' });
        return;
      }
      resolve({
        authenticated: false,
        email: null,
        method: null,
        error: error && !output.trim() ? error.message : output.trim() || 'Not logged in',
      });
    });
  });
}

export class AgyProviderAuth implements IProviderAuth {
  checkInstalled(): CliVersionProbe {
    return probeCliVersion(resolveAgyCommand());
  }

  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    if (!installed) {
      return {
        installed,
        provider: 'agy',
        installedVersion,
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity CLI is not installed',
      };
    }

    const login = await readLoginStatus();
    return {
      installed,
      provider: 'agy',
      installedVersion,
      authenticated: login.authenticated,
      email: login.email,
      method: login.method,
      error: login.authenticated ? undefined : login.error,
    };
  }
}
