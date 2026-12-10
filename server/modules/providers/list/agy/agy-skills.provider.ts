import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';

// agy's customization roots: `.agents/` in the project and `~/.gemini/config/`
// globally, each with a `skills/<name>/SKILL.md` folder.
const USER_SKILLS_DIR = path.join(os.homedir(), '.gemini', 'config', 'skills');

export class AgySkillsProvider extends SkillsProvider {
  constructor() {
    super('agy');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      { scope: 'project', rootDir: path.join(workspacePath, '.agents', 'skills'), commandPrefix: '/' },
      { scope: 'user', rootDir: USER_SKILLS_DIR, commandPrefix: '/' },
    ];
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return { scope: 'user', rootDir: USER_SKILLS_DIR, commandPrefix: '/' };
  }
}
